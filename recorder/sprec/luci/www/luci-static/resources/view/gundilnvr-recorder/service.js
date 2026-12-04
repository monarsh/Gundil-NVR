'use strict';
'require view';
'require form';

// Service options kept in UCI (/etc/config/gundilnvr-recorder). "Save & Apply"
// restarts the recorder through its procd reload trigger.
return view.extend({
	render: function() {
		var m = new form.Map('gundilnvr-recorder', _('Gundil Recorder: Service'),
			_('How the recorder service runs on this router. Cameras, storage and accounts are on the other tabs.'));
		var s = m.section(form.NamedSection, 'main', 'recorder');
		var o;

		o = s.option(form.Flag, 'enabled', _('Enabled'), _('Start the recorder at boot and keep it running.'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.Value, 'listen', _('Listen address'), _('0.0.0.0 = all interfaces. Use the LAN address to keep the web interface off the WAN.'));
		o.datatype = 'ipaddr';
		o.placeholder = '0.0.0.0';

		o = s.option(form.Value, 'port', _('Port'), _('Web interface, command line and portal access. Open it in the firewall only towards the portal.'));
		o.datatype = 'port';
		o.placeholder = '8090';

		o = s.option(form.Value, 'data_dir', _('Data folder'), _('Settings, accounts and keys (small). Recordings go to the folder set on the Storage tab.'));
		o.placeholder = '/etc/gundilnvr-recorder';

		o = s.option(form.Value, 'tls_cert', _('HTTPS certificate'), _('Optional PEM file. With a key, the recorder serves HTTPS.'));
		o.optional = true;
		o = s.option(form.Value, 'tls_key', _('HTTPS key'), _('PEM private key for the certificate.'));
		o.optional = true;

		return m.render();
	}
});
