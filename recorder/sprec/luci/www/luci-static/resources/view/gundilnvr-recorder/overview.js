'use strict';
'require view';
'require rpc';
'require poll';
'require ui';
'require uci';
'require dom';
'require sprec';

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

var callInitAction = rpc.declare({
	object: 'luci',
	method: 'setInitAction',
	params: [ 'name', 'action' ],
	expect: { result: false }
});

function isRunning(list) {
	try {
		var inst = list['gundilnvr-recorder'].instances;
		return Object.keys(inst).some(function(k) { return inst[k].running; });
	} catch (e) {
		return false;
	}
}

return view.extend({
	load: function() {
		return Promise.all([
			callServiceList('gundilnvr-recorder'),
			sprec.status(),
			uci.load('gundilnvr-recorder')
		]);
	},

	serviceAction: function(action) {
		return callInitAction('gundilnvr-recorder', action).then(function() {
			ui.addNotification(null, E('p', {}, _('Service: %s').format(action)), 'info');
		}).catch(sprec.fail);
	},

	renderBody: function(list, st) {
		var running = isRunning(list);
		var port = uci.get('gundilnvr-recorder', 'main', 'port') || '8090';
		var https = !!uci.get('gundilnvr-recorder', 'main', 'tls_cert');
		var webUrl = (https ? 'https://' : 'http://') + window.location.hostname + ':' + port + '/';
		var body = [];

		body.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Service')),
			E('p', {}, [
				_('Status: '), E('strong', {}, running ? _('running') : _('stopped')), ' · ',
				E('a', { 'href': webUrl, 'target': '_blank', 'rel': 'noopener' }, _('Open the recorder web interface')),
				' ', E('small', {}, _('(signs in with a recorder account, not the router password)'))
			]),
			E('div', {}, [
				E('button', { 'class': 'btn cbi-button cbi-button-apply', 'click': ui.createHandlerFn(this, 'serviceAction', 'start') }, _('Start')), ' ',
				E('button', { 'class': 'btn cbi-button cbi-button-reset', 'click': ui.createHandlerFn(this, 'serviceAction', 'restart') }, _('Restart')), ' ',
				E('button', { 'class': 'btn cbi-button cbi-button-remove', 'click': ui.createHandlerFn(this, 'serviceAction', 'stop') }, _('Stop'))
			])
		]));

		if (st.error) {
			body.push(E('div', { 'class': 'alert-message warning' }, st.error));
			return body;
		}
		if (!st.ffmpeg)
			body.push(E('div', { 'class': 'alert-message warning' }, _('ffmpeg is not installed: run "opkg install ffmpeg" (or "apk add ffmpeg"), then restart the service.')));
		var mv = st.move || {};
		if (mv.state === 'running')
			body.push(E('div', { 'class': 'alert-message notice' }, _('Moving recordings to %s: %d of %d files. New recordings already go there.').format(mv.to, mv.moved, mv.files)));
		else if (mv.state === 'failed')
			body.push(E('div', { 'class': 'alert-message warning' }, _('Moving recordings stopped: %d moved, %d failed. The rest are still in %s.').format(mv.moved, mv.failed || 0, mv.from)));
		if (st.storage_error)
			body.push(E('div', { 'class': 'alert-message warning' }, [ st.storage_error, ' ', E('a', { 'href': L.url('admin/services/gundilnvr-recorder/storage') }, _('Storage settings')) ]));

		var d = st.disk;
		body.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Storage')),
			E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left', 'width': '33%' }, _('Site name')), E('td', { 'class': 'td left' }, st.site_name) ]),
				E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Recordings folder')), E('td', { 'class': 'td left' }, st.recordings_dir || '-') ]),
				E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Free space')), E('td', { 'class': 'td left' }, d ? '%s %% (%s of %s)'.format(d.free_percent, sprec.bytes(d.free), sprec.bytes(d.total)) : '-') ]),
				E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left' }, _('Cleanup rule')), E('td', { 'class': 'td left' },
					_('Delete the oldest files when free space is below %s %%').format(st.min_free_percent) +
					(st.max_files_per_camera ? _(', or more than %d files for one camera').format(st.max_files_per_camera) : '')) ])
			])
		]));

		var rows = (st.cameras || []).map(function(c) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, c.name),
				E('td', { 'class': 'td left' }, sprec.stateBadge(c.status.state)),
				E('td', { 'class': 'td left' }, c.status.file || ''),
				E('td', { 'class': 'td left' }, E('small', {}, c.status.message || ''))
			]);
		});
		body.push(E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Cameras')),
			E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th left' }, _('Camera')), E('th', { 'class': 'th left' }, _('State')),
					E('th', { 'class': 'th left' }, _('Current file')), E('th', { 'class': 'th left' }, _('Note'))
				])
			].concat(rows.length ? rows : [ E('tr', { 'class': 'tr placeholder' }, E('td', { 'class': 'td' }, E('em', {}, _('No cameras yet.')))) ]))
		]));
		return body;
	},

	render: function(data) {
		var container = E('div', {}, this.renderBody(data[0], data[1]));
		poll.add(L.bind(function() {
			return Promise.all([ callServiceList('gundilnvr-recorder'), sprec.status() ]).then(L.bind(function(d) {
				dom.content(container, this.renderBody(d[0], d[1]));
			}, this));
		}, this), 5);
		return E([], [
			E('h2', {}, _('Gundil Recorder')),
			E('div', { 'class': 'cbi-map-descr' }, _('Records RTSP cameras to 5-minute MP4 files on this router\'s storage, copying video and audio without re-encoding.')),
			container
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
