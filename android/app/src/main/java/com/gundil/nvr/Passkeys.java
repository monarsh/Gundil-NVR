package com.gundil.nvr;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.CancellationSignal;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.util.ArrayList;
import java.util.List;

/**
 * Fingerprint sign-in inside the app. The phone keeps a P-256 key in the
 * Android Keystore that signs only after a fingerprint, face or screen lock
 * check. The answers have the WebAuthn format the portal already checks
 * (server/webauthn.js), so the same portal routes serve browsers and the app.
 * This also works on an IP address, where browsers refuse passkeys.
 */
@android.annotation.TargetApi(30)   // created only when supported()
final class Passkeys {
    interface Done { void ok(JSONObject result); void fail(String name, String message); }

    private static final int AUTHENTICATORS =
            BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.DEVICE_CREDENTIAL;
    private final Activity activity;
    private final SharedPreferences prefs;

    /** Keys that need the fingerprint (or screen lock) for each use: Android 11+. */
    static boolean supported() { return android.os.Build.VERSION.SDK_INT >= 30; }

    /** The phone has a fingerprint or face set up (checked each time: it can be added later). */
    boolean hasBiometric() {
        try {
            BiometricManager bm = activity.getSystemService(BiometricManager.class);
            return bm != null && bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS;
        } catch (Exception e) {
            return false;
        }
    }

    Passkeys(Activity activity, SharedPreferences prefs) {
        this.activity = activity;
        this.prefs = prefs;
    }

    // ---- stored list: {id, rpId, userId, name} per key; the private key is in the Keystore ----
    private JSONArray list() {
        try { return new JSONArray(prefs.getString("passkeys", "[]")); } catch (Exception e) { return new JSONArray(); }
    }
    private void saveList(JSONArray a) { prefs.edit().putString("passkeys", a.toString()).apply(); }

    private static String b64u(byte[] b) { return WebAuthnFormat.b64u(b); }
    private static byte[] sha256(byte[] b) throws Exception { return WebAuthnFormat.sha256(b); }

    /** navigator.credentials.create(), for `origin` (the page's own). */
    void create(JSONObject o, String origin, Done done) {
        try {
            String rpId = o.getJSONObject("rp").getString("id");
            if (!rpId.equals(android.net.Uri.parse(origin).getHost())) { done.fail("SecurityError", "Wrong address"); return; }
            JSONObject user = o.getJSONObject("user");
            JSONArray exclude = o.optJSONArray("excludeCredentials");
            JSONArray mine = list();
            for (int i = 0; exclude != null && i < exclude.length(); i++) {
                String id = exclude.getJSONObject(i).getString("id");
                for (int j = 0; j < mine.length(); j++) {
                    if (mine.getJSONObject(j).getString("id").equals(id)) {
                        done.fail("InvalidStateError", "This phone already has fingerprint sign-in for this account.");
                        return;
                    }
                }
            }
            String challenge = o.getString("challenge");
            prompt("Add fingerprint sign-in", user.getString("name") + " on " + rpId, null, new PromptDone() {
                public void ok(Signature unused) {
                    try {
                        byte[] credId = new byte[16];
                        new SecureRandom().nextBytes(credId);
                        String id = b64u(credId);
                        KeyPairGenerator g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore");
                        g.initialize(new KeyGenParameterSpec.Builder("pk-" + id, KeyProperties.PURPOSE_SIGN)
                                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                                .setDigests(KeyProperties.DIGEST_SHA256)
                                .setUserAuthenticationRequired(true)
                                .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG | KeyProperties.AUTH_DEVICE_CREDENTIAL)
                                .build());
                        ECPublicKey pub = (ECPublicKey) g.generateKeyPair().getPublic();
                        byte[] att = WebAuthnFormat.attestationObject(WebAuthnFormat.registrationAuthData(rpId, credId, pub));
                        byte[] clientData = WebAuthnFormat.clientData("webauthn.create", challenge, origin);
                        // Pending until the portal saved it (added()); a failed add leaves no key behind.
                        JSONArray a = list();
                        a.put(new JSONObject().put("id", id).put("rpId", rpId).put("userId", user.getString("id")).put("name", user.getString("name")).put("pending", true));
                        saveList(a);
                        done.ok(new JSONObject().put("id", id)
                                .put("clientDataJSON", b64u(clientData))
                                .put("attestationObject", b64u(att)));
                    } catch (Exception e) {
                        done.fail("UnknownError", "Could not make the key: " + e.getMessage());
                    }
                }
                public void fail(String name, String msg) { done.fail(name, msg); }
            });
        } catch (Exception e) {
            done.fail("UnknownError", e.getMessage());
        }
    }

    /**
     * The portal saved key `id`: it is now the phone's only key for that account
     * on that address. Returns the ids of the keys it replaced (the page removes
     * them from the portal too).
     */
    JSONArray added(String id) {
        JSONArray replaced = new JSONArray();
        try {
            JSONArray a = list(), kept = new JSONArray();
            JSONObject me = null;
            for (int i = 0; i < a.length(); i++) if (a.getJSONObject(i).getString("id").equals(id)) me = a.getJSONObject(i);
            if (me == null) return replaced;
            me.remove("pending");
            for (int i = 0; i < a.length(); i++) {
                JSONObject k = a.getJSONObject(i);
                if (k != me && k.getString("rpId").equals(me.getString("rpId")) && k.getString("userId").equals(me.getString("userId"))) {
                    replaced.put(k.getString("id"));
                    deleteKey(k.getString("id"));
                } else kept.put(k);
            }
            saveList(kept);
        } catch (Exception ignored) { }
        return replaced;
    }

    /** The portal does not know key `id` (removed there): remove it from the phone. */
    void forget(String id) {
        try {
            JSONArray a = list(), kept = new JSONArray();
            for (int i = 0; i < a.length(); i++) if (!a.getJSONObject(i).getString("id").equals(id)) kept.put(a.getJSONObject(i));
            saveList(kept);
            deleteKey(id);
        } catch (Exception ignored) { }
    }

    private static void deleteKey(String id) {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            ks.deleteEntry("pk-" + id);
        } catch (Exception ignored) { }
    }

    /** navigator.credentials.get(): pick the account, check the fingerprint, sign. */
    void get(JSONObject o, String origin, Done done) {
        try {
            String rpId = o.getString("rpId");
            if (!rpId.equals(android.net.Uri.parse(origin).getHost())) { done.fail("SecurityError", "Wrong address"); return; }
            String challenge = o.getString("challenge");
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            List<JSONObject> keys = new ArrayList<>();
            JSONArray a = list(), kept = new JSONArray();
            for (int i = 0; i < a.length(); i++) {
                JSONObject k = a.getJSONObject(i);
                if (!ks.containsAlias("pk-" + k.getString("id"))) continue;   // key gone (screen lock removed)
                if (k.optBoolean("pending")) { deleteKey(k.getString("id")); continue; }   // the portal never saved it
                kept.put(k);
                if (k.getString("rpId").equals(rpId)) keys.add(k);
            }
            saveList(kept);
            if (keys.isEmpty()) {
                done.fail("NotAllowedError", "This phone has no fingerprint sign-in for " + rpId + ". Sign in with your password, then add it in the menu: Fingerprint sign-in.");
                return;
            }
            if (keys.size() == 1) { sign(keys.get(0), rpId, challenge, origin, done); return; }
            String[] names = new String[keys.size()];
            for (int i = 0; i < names.length; i++) names[i] = keys.get(i).getString("name");
            new AlertDialog.Builder(activity).setTitle("Sign in as")
                    .setItems(names, (d, which) -> sign(keys.get(which), rpId, challenge, origin, done))
                    .setOnCancelListener(d -> done.fail("NotAllowedError", "Cancelled."))
                    .show();
        } catch (Exception e) {
            done.fail("UnknownError", e.getMessage());
        }
    }

    private void sign(JSONObject k, String rpId, String challenge, String origin, Done done) {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
            ks.load(null);
            Signature sig = Signature.getInstance("SHA256withECDSA");
            sig.initSign((PrivateKey) ks.getKey("pk-" + k.getString("id"), null));
            prompt("Sign in", k.getString("name") + " on " + rpId, sig, new PromptDone() {
                public void ok(Signature s) {
                    try {
                        byte[] authData = WebAuthnFormat.assertionAuthData(rpId);
                        byte[] clientData = WebAuthnFormat.clientData("webauthn.get", challenge, origin);
                        s.update(authData);
                        s.update(sha256(clientData));
                        done.ok(new JSONObject().put("id", k.getString("id"))
                                .put("clientDataJSON", b64u(clientData))
                                .put("authenticatorData", b64u(authData))
                                .put("signature", b64u(s.sign()))
                                .put("userHandle", k.getString("userId")));
                    } catch (Exception e) {
                        done.fail("UnknownError", e.getMessage());
                    }
                }
                public void fail(String name, String msg) { done.fail(name, msg); }
            });
        } catch (android.security.keystore.KeyPermanentlyInvalidatedException e) {
            done.fail("NotAllowedError", "The phone's screen lock changed. Remove this fingerprint sign-in and add it again.");
        } catch (Exception e) {
            done.fail("UnknownError", e.getMessage());
        }
    }

    // ---- fingerprint / face / screen lock ----
    private interface PromptDone { void ok(Signature s); void fail(String name, String msg); }

    private void prompt(String title, String subtitle, Signature sig, PromptDone done) {
        BiometricManager bm = activity.getSystemService(BiometricManager.class);
        if (bm == null || bm.canAuthenticate(AUTHENTICATORS) != BiometricManager.BIOMETRIC_SUCCESS) {
            done.fail("NotSupportedError", "Set up a fingerprint or a screen lock on this phone first.");
            return;
        }
        BiometricPrompt p = new BiometricPrompt.Builder(activity)
                .setTitle(title).setSubtitle(subtitle)
                .setAllowedAuthenticators(AUTHENTICATORS)
                .build();
        BiometricPrompt.AuthenticationCallback cb = new BiometricPrompt.AuthenticationCallback() {
            @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult r) {
                done.ok(r.getCryptoObject() != null ? r.getCryptoObject().getSignature() : null);
            }
            @Override public void onAuthenticationError(int code, CharSequence msg) {
                done.fail("NotAllowedError", String.valueOf(msg));
            }
        };
        if (sig != null) p.authenticate(new BiometricPrompt.CryptoObject(sig), new CancellationSignal(), activity.getMainExecutor(), cb);
        else p.authenticate(new CancellationSignal(), activity.getMainExecutor(), cb);
    }

}
