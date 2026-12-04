'use strict';
'require baseclass';
'require rpc';
'require ui';

// Shared helpers for the Gundil Recorder LuCI pages. Every call goes to the
// rpcd plugin /usr/libexec/rpcd/gundilnvr-recorder, which talks to the
// recorder service on this router.

function decl(method, params) {
	return rpc.declare({
		object: 'gundilnvr-recorder',
		method: method,
		params: params || [],
		expect: { '': {} }
	});
}

return baseclass.extend({
	status: decl('status'),
	cameras: decl('cameras'),
	cameraAdd: decl('camera_add', [ 'name', 'url', 'transport', 'enabled' ]),
	cameraUpdate: decl('camera_update', [ 'id', 'name', 'url', 'transport', 'enabled' ]),
	cameraDelete: decl('camera_delete', [ 'id', 'delete_recordings' ]),
	settings: decl('settings'),
	settingsSet: decl('settings_set', [ 'site_name', 'recordings_dir', 'move_recordings', 'min_free_percent', 'max_files_per_camera', 'idle_minutes' ]),
	cleanup: decl('cleanup'),
	mounts: decl('mounts'),
	keys: decl('keys'),
	keyAdd: decl('key_add', [ 'name', 'allow_delete', 'allow_update', 'allow_cameras', 'allow_signin' ]),
	keySet: decl('key_set', [ 'id', 'allow_delete', 'allow_update', 'allow_cameras', 'allow_signin' ]),
	keyDelete: decl('key_delete', [ 'id' ]),
	users: decl('users'),
	userPassword: decl('user_password', [ 'username', 'password' ]),

	// Reject on {error: ...} replies so callers can .catch() one way.
	check: function(res) {
		if (res && res.error)
			throw new Error(res.error);
		return res;
	},

	items: function(res) {
		return (res && Array.isArray(res.items)) ? res.items : [];
	},

	fail: function(err) {
		ui.addNotification(null, E('p', {}, err.message || String(err)), 'danger');
	},

	bytes: function(n) {
		if (n == null) return '-';
		var u = [ 'B', 'KB', 'MB', 'GB', 'TB' ], i = 0;
		while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
		return n.toFixed(i ? 1 : 0) + ' ' + u[i];
	},

	stateBadge: function(state) {
		var colors = { recording: '#2e9e6e', connecting: '#c88a2a', starting: '#c88a2a', error: '#d04545' };
		return E('span', {
			'style': 'display:inline-block;padding:1px 8px;border-radius:10px;color:#fff;background:' + (colors[state] || '#888')
		}, state);
	},

	// A labelled input row for modal dialogs.
	row: function(label, input, hint) {
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, label),
			E('div', { 'class': 'cbi-value-field' }, [ input, hint ? E('div', { 'class': 'cbi-value-description' }, hint) : '' ])
		]);
	}
});
