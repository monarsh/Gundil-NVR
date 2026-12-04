'use strict';
'require view';
'require ui';
'require sprec';

function passwordProblem(pw, username) {
	if (pw.length < 8) return _('Password must be at least 8 characters');
	if (pw.trim().toLowerCase() === username.trim().toLowerCase()) return _('Password cannot be the same as the username');
	return null;
}

return view.extend({
	load: function() {
		return Promise.all([ sprec.users(), sprec.keys() ]);
	},

	refresh: function() {
		return this.load().then(L.bind(function(data) {
			var node = document.getElementById('sprec-access');
			node.parentNode.replaceChild(this.renderBody(data), node);
		}, this));
	},

	passwordDialog: function(title, username, withName, apply) {
		var name = E('input', { 'class': 'cbi-input-text', 'type': 'text', 'value': username || '' });
		var pw = E('input', { 'class': 'cbi-input-password', 'type': 'password', 'autocomplete': 'new-password' });
		var self = this;
		ui.showModal(title, [
			withName ? sprec.row(_('Username'), name, _('2-32 characters: a-z 0-9 . _ -')) : '',
			sprec.row(_('New password'), pw, _('Must be changed at the next sign-in on the recorder.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', {
					'class': 'btn cbi-button-positive',
					'click': ui.createHandlerFn(this, function() {
						var problem = passwordProblem(pw.value, name.value);
						if (problem) return sprec.fail(new Error(problem));
						return apply(name.value.trim().toLowerCase(), pw.value).then(sprec.check).then(function() {
							ui.hideModal();
							return self.refresh();
						}).catch(sprec.fail);
					})
				}, _('Save'))
			])
		]);
	},

	newKey: function() {
		var self = this;
		var allowDelete = confirm(_('Allow the portal to manage recordings with this key (delete recordings, change the maximum files per camera)?\n\nOK = allow, Cancel = do not allow.'));
		var allowUpdate = confirm(_('Allow the portal to install new versions of the recorder program with this key (software updates)?\n\nOK = allow, Cancel = do not allow.'));
		var allowCameras = confirm(_('Allow the portal to manage cameras with this key (it then sees camera addresses with their passwords)?\n\nOK = allow, Cancel = do not allow.'));
		var allowSignin = confirm(_('Allow portal admins to open this recorder\'s web interface without a password, and to set account passwords (full control)?\n\nOK = allow, Cancel = do not allow.'));
		return sprec.keyAdd('Gundil portal', allowDelete, allowUpdate, allowCameras, allowSignin).then(sprec.check).then(function(k) {
			ui.showModal(_('Portal access key'), [
				E('p', {}, _('Copy this key now; it is shown only once. The portal does not need it: Install recorder (or installing again) gives the portal its key automatically.')),
				E('pre', { 'style': 'user-select:all;white-space:pre-wrap;word-break:break-all' }, k.key),
				E('div', { 'class': 'right' }, E('button', { 'class': 'btn cbi-button-positive', 'click': function() { ui.hideModal(); self.refresh(); } }, _('Done')))
			]);
		}).catch(sprec.fail);
	},

	toggle: function(k, field) {
		var box = E('input', { 'type': 'checkbox' });
		box.checked = !!k[field];
		box.addEventListener('change', function() {
			box.disabled = true;
			var v = function(f) { return field === f ? box.checked : !!k[f]; };
			var args = [ k.id, v('allow_delete'), v('allow_update'), v('allow_cameras'), v('allow_signin') ];
			sprec.keySet.apply(sprec, args).then(sprec.check).then(function() {
				k[field] = box.checked;
			}).catch(function(e) { box.checked = !!k[field]; sprec.fail(e); }).finally(function() { box.disabled = false; });
		});
		return box;
	},

	renderBody: function(data) {
		var users = sprec.items(data[0]), keys = sprec.items(data[1]);
		if (data[0].error)
			return E('div', { 'id': 'sprec-access', 'class': 'alert-message warning' }, data[0].error);
		var self = this;
		var userRows = users.map(function(u) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, u.username),
				E('td', { 'class': 'td left' }, u.must_change_password ? _('must change password') : ''),
				E('td', { 'class': 'td right' }, [
					E('button', { 'class': 'btn cbi-button-edit', 'click': function() {
						self.passwordDialog(_('Set password for %s').format(u.username), u.username, false, function(n, pw) { return sprec.userPassword(u.username, pw); });
					} }, _('Set password'))
				])
			]);
		});
		var keyRows = keys.map(function(k) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, k.name),
				E('td', { 'class': 'td left' }, E('code', {}, '...' + k.hint)),
				E('td', { 'class': 'td left' }, self.toggle(k, 'allow_delete')),
				E('td', { 'class': 'td left' }, self.toggle(k, 'allow_cameras')),
				E('td', { 'class': 'td left' }, self.toggle(k, 'allow_update')),
				E('td', { 'class': 'td left' }, self.toggle(k, 'allow_signin')),
				E('td', { 'class': 'td left' }, new Date(k.created * 1000).toLocaleString()),
				E('td', { 'class': 'td right' }, E('button', { 'class': 'btn cbi-button-remove', 'click': ui.createHandlerFn(self, function() {
					if (!confirm(_('Revoke key "%s"? The portal loses access until it gets a new key.').format(k.name))) return;
					return sprec.keyDelete(k.id).then(sprec.check).then(L.bind(self.refresh, self)).catch(sprec.fail);
				}) }, _('Revoke')))
			]);
		});
		var empty = function(text) { return [ E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td' }, E('em', {}, text))) ]; };
		return E('div', { 'id': 'sprec-access' }, [
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Admin account')),
				E('p', {}, _('The recorder has one account, admin, for its web interface and command line. Portal admins open the recorder from the portal without it; the portal can also set this password.')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [ E('th', { 'class': 'th left' }, _('Username')), E('th', { 'class': 'th left' }), E('th', { 'class': 'th' }) ])
				].concat(userRows.length ? userRows : empty(_('No accounts.'))))
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Portal access keys')),
				E('p', {}, _('A key lets the Gundil portal list and play this site\'s recordings and, if ticked, manage recordings or cameras, install software updates, or sign portal admins in to this recorder.')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [ E('th', { 'class': 'th left' }, _('Name')), E('th', { 'class': 'th left' }, _('Ends with')), E('th', { 'class': 'th left' }, _('Can manage recordings')), E('th', { 'class': 'th left' }, _('Can manage cameras')), E('th', { 'class': 'th left' }, _('Can update software')), E('th', { 'class': 'th left' }, _('Can sign in from the portal')), E('th', { 'class': 'th left' }, _('Created')), E('th', { 'class': 'th' }) ])
				].concat(keyRows.length ? keyRows : empty(_('No keys yet.')))),
				E('div', { 'class': 'right' }, E('button', { 'class': 'btn cbi-button-add', 'click': ui.createHandlerFn(this, 'newKey') }, _('New key')))
			])
		]);
	},

	render: function(data) {
		return E([], [
			E('h2', {}, _('Gundil Recorder: Accounts & portal access')),
			this.renderBody(data)
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
