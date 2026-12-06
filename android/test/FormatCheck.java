package com.gundil.nvr;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;

/**
 * Makes the app's answers on a computer, with a normal P-256 key in place of
 * the Keystore: server/tests/android-format.test.js checks them with
 * server/webauthn.js. Arguments: rpId origin challengeAdd challengeSignIn.
 */
public class FormatCheck {
    public static void main(String[] a) throws Exception {
        String rpId = a[0], origin = a[1];
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair kp = g.generateKeyPair();
        byte[] credId = new byte[16];
        new java.security.SecureRandom().nextBytes(credId);
        byte[] att = WebAuthnFormat.attestationObject(WebAuthnFormat.registrationAuthData(rpId, credId, (ECPublicKey) kp.getPublic()));
        byte[] cd1 = WebAuthnFormat.clientData("webauthn.create", a[2], origin);
        byte[] ad = WebAuthnFormat.assertionAuthData(rpId);
        byte[] cd2 = WebAuthnFormat.clientData("webauthn.get", a[3], origin);
        Signature s = Signature.getInstance("SHA256withECDSA");
        s.initSign(kp.getPrivate());
        s.update(ad);
        s.update(WebAuthnFormat.sha256(cd2));
        System.out.println("{\"add\":{\"clientDataJSON\":\"" + WebAuthnFormat.b64u(cd1) + "\",\"attestationObject\":\"" + WebAuthnFormat.b64u(att)
                + "\"},\"signIn\":{\"id\":\"" + WebAuthnFormat.b64u(credId) + "\",\"clientDataJSON\":\"" + WebAuthnFormat.b64u(cd2)
                + "\",\"authenticatorData\":\"" + WebAuthnFormat.b64u(ad) + "\",\"signature\":\"" + WebAuthnFormat.b64u(s.sign()) + "\"}}");
    }
}
