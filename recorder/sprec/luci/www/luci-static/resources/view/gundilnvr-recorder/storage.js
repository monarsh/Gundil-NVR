'use strict';
'require view';
'require ui';
'require sprec';

return view.extend({
	load: function() {
		return Promise.all([ sprec.settings(), sprec.mounts(), sprec.status() ]);
	},

	render: function(data) {
		var s = data[0], disks = sprec.items(data[1]), st = data[2];
		if (s.error)
			return E('div', { 'class': 'alert-message warning' }, s.error);

		var site = E('input', { 'class': 'cbi-input-text', 'type': 'text', 'value': s.site_name, 'maxlength': 60 });
		var dir = E('input', { 'class': 'cbi-input-text', 'type': 'text', 'value': s.recordings_dir || '', 'placeholder': '/root/recordings (default)', 'style': 'width:100%' });
		var move = E('input', { 'type': 'checkbox' });
		var minFree = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': 0, 'max': 90, 'step': 0.5, 'value': s.min_free_percent });
		var maxPerCam = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': 0, 'value': s.max_files_per_camera || 0 });
		var idleMin = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': 0, 'max': 1440, 'value': s.idle_minutes });

		var diskRows = disks.map(function(d) {
			var target = d.mount.replace(/\/$/, '') + '/recordings';
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, E('code', {}, d.mount)),
				E('td', { 'class': 'td left' }, d.device + ' (' + d.fstype + ')'),
				E('td', { 'class': 'td left' }, sprec.bytes(d.free) + ' / ' + sprec.bytes(d.total)),
				E('td', { 'class': 'td right' }, E('button', {
					'class': 'btn cbi-button',
					'click': function() { dir.value = target; }
				}, _('Use %s').format(target)))
			]);
		});

		return E([], [
			E('h2', {}, _('Gundil Recorder: Storage')),
			E('div', { 'class': 'cbi-map-descr' }, _('Without a folder set, recordings go to /root/recordings on the router\'s own storage. That suits routers with large eMMC storage; on small flash, use a USB disk or SD card (it also spares the flash).')),
			st.storage_error ? E('div', { 'class': 'alert-message warning' }, st.storage_error) : '',
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Mounted disks')),
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th left' }, _('Mount point')), E('th', { 'class': 'th left' }, _('Device')),
						E('th', { 'class': 'th left' }, _('Free / total')), E('th', { 'class': 'th' })
					])
				].concat(diskRows.length ? diskRows : [ E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td' },
					E('em', {}, _('No writable disk under /mnt. Plug in a USB disk and mount it (System → Mount Points).')))) ]))
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Settings')),
				sprec.row(_('Site name'), site, _('Shown in the Gundil portal.')),
				sprec.row(_('Recordings folder'), dir, _('Empty: /root/recordings on the router\'s own storage. Created if missing. Recording starts as soon as this is saved.')),
				sprec.row(_('Move existing recordings'), E('label', {}, [ move, ' ', _('When changing the folder, move the existing recordings to the new one') ]),
					_('Moves in the background; progress shows on the Overview tab. Without this, existing recordings stay in the old folder and are no longer shown.')),
				sprec.row(_('Keep free (%)'), minFree, _('When free space drops below this, the oldest recordings of all cameras are deleted. 0 = off.')),
				sprec.row(_('Maximum files per camera'), maxPerCam, _('When one camera has more files, its oldest are deleted. 288 = 1 day, 2016 = 7 days. 0 = no limit.')),
				sprec.row(_('Sign out after inactivity (minutes)'), idleMin, _('Recorder web interface and command line. 0 = off, otherwise 5-1440.')),
				E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn cbi-button',
						'click': ui.createHandlerFn(this, function() {
							return sprec.cleanup().then(sprec.check).then(function(r) {
								ui.addNotification(null, E('p', {}, _('Storage checked: %d file(s) deleted.').format(r.deleted)), 'info');
							}).catch(sprec.fail);
						})
					}, _('Run cleanup now')), ' ',
					E('button', {
						'class': 'btn cbi-button-save',
						'click': ui.createHandlerFn(this, function() {
							return sprec.settingsSet(site.value, dir.value.trim(), move.checked, Number(minFree.value), Number(maxPerCam.value), Number(idleMin.value))
							.then(sprec.check).then(function() {
								ui.addNotification(null, E('p', {}, _('Storage settings saved.')), 'info');
							}).catch(sprec.fail);
						})
					}, _('Save'))
				])
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
