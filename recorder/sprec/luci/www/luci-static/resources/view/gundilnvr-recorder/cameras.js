'use strict';
'require view';
'require ui';
'require sprec';

function maskUrl(url) {
	return String(url || '').replace(/\/\/([^:@\/]+):[^@\/]*@/, '//$1:***@');
}

return view.extend({
	load: function() {
		return sprec.cameras();
	},

	reload: function() {
		return sprec.cameras().then(sprec.check).then(L.bind(function(res) {
			var node = document.getElementById('sprec-cameras');
			node.parentNode.replaceChild(this.renderTable(sprec.items(res)), node);
		}, this)).catch(sprec.fail);
	},

	editDialog: function(cam) {
		var name = E('input', { 'class': 'cbi-input-text', 'type': 'text', 'value': cam ? cam.name : '', 'maxlength': 60 });
		var url = E('input', { 'class': 'cbi-input-text', 'type': 'text', 'value': cam ? cam.url : '', 'placeholder': 'rtsp://user:password@192.168.1.64:554/stream1', 'style': 'width:100%' });
		var transport = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'tcp', 'selected': !cam || cam.transport === 'tcp' ? '' : null }, _('TCP (most reliable)')),
			E('option', { 'value': 'udp', 'selected': cam && cam.transport === 'udp' ? '' : null }, _('UDP'))
		]);
		var enabled = E('input', { 'type': 'checkbox', 'checked': !cam || cam.enabled ? '' : null });
		var self = this;

		ui.showModal(cam ? _('Edit camera') : _('Add camera'), [
			sprec.row(_('Name'), name),
			sprec.row(_('RTSP address'), url, _('Video and audio are copied as they are into 5-minute MP4 files.')),
			sprec.row(_('Transport'), transport),
			sprec.row(_('Record'), enabled),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', {
					'class': 'btn cbi-button-positive',
					'click': ui.createHandlerFn(this, function() {
						var p = cam
							? sprec.cameraUpdate(cam.id, name.value, url.value, transport.value, enabled.checked)
							: sprec.cameraAdd(name.value, url.value, transport.value, enabled.checked);
						return p.then(sprec.check).then(function() {
							ui.hideModal();
							return self.reload();
						}).catch(sprec.fail);
					})
				}, cam ? _('Save') : _('Add'))
			])
		]);
	},

	deleteDialog: function(cam) {
		var wipe = E('input', { 'type': 'checkbox' });
		var self = this;
		ui.showModal(_('Remove camera'), [
			E('p', {}, _('Stop recording "%s"? Existing files stay until storage management deletes them, unless you tick the box.').format(cam.name)),
			E('label', {}, [ wipe, ' ', _('Also delete its recordings now') ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', {
					'class': 'btn cbi-button-negative',
					'click': ui.createHandlerFn(this, function() {
						return sprec.cameraDelete(cam.id, wipe.checked).then(sprec.check).then(function() {
							ui.hideModal();
							return self.reload();
						}).catch(sprec.fail);
					})
				}, _('Remove'))
			])
		]);
	},

	renderTable: function(cams) {
		var rows = cams.map(L.bind(function(c) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ c.name, E('br'), E('small', {}, c.id) ]),
				E('td', { 'class': 'td left' }, E('code', {}, maskUrl(c.url))),
				E('td', { 'class': 'td left' }, String(c.transport).toUpperCase()),
				E('td', { 'class': 'td left' }, sprec.stateBadge(c.status.state)),
				E('td', { 'class': 'td right' }, [
					E('button', { 'class': 'btn cbi-button-edit', 'click': ui.createHandlerFn(this, 'editDialog', c) }, _('Edit')), ' ',
					E('button', { 'class': 'btn cbi-button-remove', 'click': ui.createHandlerFn(this, 'deleteDialog', c) }, _('Remove'))
				])
			]);
		}, this));
		return E('table', { 'class': 'table', 'id': 'sprec-cameras' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th left' }, _('Name')), E('th', { 'class': 'th left' }, _('RTSP address')),
				E('th', { 'class': 'th left' }, _('Transport')), E('th', { 'class': 'th left' }, _('State')), E('th', { 'class': 'th' })
			])
		].concat(rows.length ? rows : [ E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td' }, E('em', {}, _('No cameras yet.')))) ]));
	},

	render: function(res) {
		var content = res.error ? E('div', { 'class': 'alert-message warning' }, res.error) : this.renderTable(sprec.items(res));
		return E([], [
			E('h2', {}, _('Gundil Recorder: Cameras')),
			E('div', { 'class': 'cbi-map-descr' }, _('RTSP cameras recorded on this router. Each enabled camera is recorded continuously.')),
			E('div', { 'class': 'cbi-section' }, [
				content,
				E('div', { 'class': 'right', 'style': 'margin-top:1em' },
					E('button', { 'class': 'btn cbi-button-add', 'click': ui.createHandlerFn(this, 'editDialog', null) }, _('Add camera')))
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
