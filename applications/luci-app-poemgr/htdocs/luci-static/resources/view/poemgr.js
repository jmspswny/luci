'use strict';
'require view';
'require dom';
'require fs';
'require poll';
'require uci';
'require ui';

const POEMGR_CMD = '/sbin/poemgr';
const POEMGR_INIT = '/etc/init.d/poemgr';

/* Realtek RTL8238B on later UniFi Switch Flex revisions: needs host-loaded firmware */
const FW_MODEL = 'RTL8238B';
const FW_PATH = '/lib/firmware/rtl8238b-pse.bin';
const FW_INSTALL_CMD = '/usr/sbin/rtl8238b-fw-install';
const FW_UPLOAD_PATH = '/tmp/rtl8238b-fw-image.bin';

/* Realtek RTL8238C on newer Flex boards: needs firmware OpenWrt cannot load yet */
const UNSUPPORTED_MODELS = [ 'RTL8238C' ];

const MODELS = {
	'PD69104': 'Microchip PD69104',
	'RTL8238B': 'Realtek RTL8238B',
	'RTL8238C': 'Realtek RTL8238C',
	'RTL8239': 'Realtek RTL8239',
	'ip8008': 'IC Plus IP8008'
};

const FAULTS = {
	'power-budget-exceeded': _('Power budget exceeded'),
	'over-temperature': _('Over temperature'),
	'short-circuit': _('Short circuit'),
	'resistance-too-low': _('Signature resistance too low'),
	'resistance-too-high': _('Signature resistance too high'),
	'capacity-too-high': _('Capacitance too high'),
	'open-circuit': _('No device connected'),
	'over-current': _('Over current'),
	'classification-error': _('Classification error'),
	'unknown': _('Unknown fault')
};

/* Readings shown in their own rows or columns; any others are listed as poemgr names them */
const KNOWN_PSE_KEYS = [ 'model', 'firmware', 'supply_voltage', 'temperature' ];
const KNOWN_PORT_KEYS = [ 'idx', 'enabled', 'active', 'poe_class', 'power', 'power_limit', 'name', 'faults', 'voltage', 'current' ];

function formatWatts(mw) {
	return (mw != null && mw >= 0) ? '%.1f W'.format(mw / 1000) : '-';
}

function extraReadings(obj, known) {
	return Object.keys(obj || {}).filter((k) => !known.includes(k) && obj[k] != null && typeof obj[k] != 'object')
		.map((k) => [ k, String(obj[k]) ]);
}

/* poemgr prints what it knows on stdout even when PoE is not running */
function getPoeStatus() {
	return fs.exec(POEMGR_CMD, [ 'show' ]).then((res) => {
		try {
			return JSON.parse(res.stdout);
		}
		catch (e) {
			return null;
		}
	}).catch(() => null);
}

function makeTable(rows) {
	return E('table', { 'class': 'table' }, rows.map((row) => E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left', 'width': '33%' }, row[0]),
		E('td', { 'class': 'td left' }, row[1])
	])));
}

return view.extend({
	load() {
		return Promise.all([
			getPoeStatus(),
			L.resolveDefault(fs.stat(FW_PATH), null),
			L.resolveDefault(fs.stat(FW_INSTALL_CMD), null),
			L.resolveDefault(uci.load('poemgr'), null)
		]);
	},

	renderStatus(data) {
		const [ poe, fw, installer ] = data;
		const pses = (poe && Array.isArray(poe.pse)) ? poe.pse : [];
		const ready = !!(poe && poe.ready !== false && poe.output);
		const disabled = uci.get('poemgr', 'settings', 'disabled') == '1';
		const fwPse = pses.find((p) => p.model == FW_MODEL);
		const unsupported = pses.find((p) => UNSUPPORTED_MODELS.includes(p.model));
		const rows = [];
		let state;

		if (ready)
			state = E('strong', {}, _('Running'));
		else if (unsupported)
			state = _('Not running: this PoE controller is not supported by OpenWrt yet');
		else if (disabled)
			state = _('Disabled in /etc/config/poemgr');
		else if (fwPse && !fw)
			state = _('Not running: the PoE controller firmware has to be uploaded first');
		else if (fwPse)
			state = _('Not running: the PoE controller firmware is installed but not loaded. If this persists, check the system log.');
		else
			state = _('Not running, see the system log for details');

		rows.push([ _('PoE'), state ]);

		pses.forEach((pse, i) => {
			const suffix = (pses.length > 1) ? ' %d'.format(i + 1) : '';

			rows.push([ _('PoE controller') + suffix, pse.model ? (MODELS[pse.model] || pse.model) : _('Unknown') ]);

			if (UNSUPPORTED_MODELS.includes(pse.model))
				rows.push([ _('Controller firmware') + suffix, E('strong', {}, _('Needs firmware that OpenWrt cannot load yet')) ]);
			else if (pse.model && pse.model != FW_MODEL)
				rows.push([ _('Controller firmware') + suffix, _('Built in, no firmware upload needed') ]);
			else if (pse.model == FW_MODEL)
				rows.push([ _('Controller firmware') + suffix, (ready && pse.firmware)
					? _('Version %s, loaded').format(pse.firmware)
					: fw ? _('Installed, not loaded yet') : E('strong', {}, _('Upload required, see below')) ]);

			if (pse.supply_voltage > 0)
				rows.push([ _('Supply voltage') + suffix, '%.1f V'.format(pse.supply_voltage / 1000) ]);

			if (pse.temperature != null)
				rows.push([ _('Temperature') + suffix, '%d °C'.format(pse.temperature) ]);

			const extra = ready ? extraReadings(pse, KNOWN_PSE_KEYS) : [];

			if (extra.length)
				rows.push([ _('Controller details') + suffix, E('button', {
					'class': 'btn cbi-button',
					'click': () => this.showReadings((MODELS[pse.model] || pse.model || _('PoE controller')) + suffix, extra)
				}, _('Show')) ]);
		});

		if (ready && poe.input)
			rows.push([ _('PoE input'), poe.input.type || '-' ]);

		if (ready)
			rows.push([ _('Power budget'), poe.output.power_budget > 0
				? _('%s W (output %s)').format(+(poe.output.power_budget / 1000).toFixed(1), poe.output.type || '-')
				: '-' ]);

		const nodes = [
			E('div', { 'class': 'cbi-section' }, [ E('h3', {}, _('Status')), makeTable(rows) ])
		];

		if (ready && poe.output.ports)
			nodes.push(this.renderPorts(poe.output.ports));

		if (fwPse)
			nodes.push(this.renderFirmware(fw, installer, ready, disabled));

		return nodes;
	},

	renderPorts(ports) {
		const list = Object.keys(ports).map((idx) => Object.assign({ idx: +idx }, ports[idx]));
		const hasVI = list.some((p) => p.voltage != null || p.current != null);
		const hasExtra = list.some((p) => extraReadings(p, KNOWN_PORT_KEYS).length > 0);
		let total = 0;

		list.sort((a, b) => L.naturalCompare(a.name || '', b.name || '') || a.idx - b.idx);

		const header = [
			_('Port'), _('Status'), _('Class'), _('Power'), _('Limit')
		].concat(hasVI ? [ _('Voltage'), _('Current') ] : [])
		 .concat(hasExtra ? [ _('Details') ] : []);

		const rows = list.map((p) => {
			let status;

			if (!p.enabled)
				status = E('em', {}, _('Disabled'));
			else if (p.active)
				status = E('strong', {}, _('Powered'));
			else if (Array.isArray(p.faults) && p.faults.length)
				status = p.faults.map((f) => FAULTS[f] || f).join(', ');
			else
				status = _('Searching');

			if (p.active && p.power > 0)
				total += p.power;

			const cells = [
				p.name || _('Port %d').format(p.idx + 1),
				status,
				(p.active && p.poe_class >= 0) ? String(p.poe_class) : '-',
				p.active ? formatWatts(p.power) : '-',
				(p.enabled && p.power_limit > 0) ? formatWatts(p.power_limit) : '-'
			];

			if (hasVI)
				cells.push(
					(p.active && p.voltage > 0) ? '%.1f V'.format(p.voltage / 1000) : '-',
					(p.active && p.current >= 0) ? '%d mA'.format(p.current) : '-');

			if (hasExtra) {
				const extra = extraReadings(p, KNOWN_PORT_KEYS);

				cells.push(extra.length ? E('button', {
					'class': 'btn cbi-button',
					'click': () => this.showReadings(p.name || _('Port %d').format(p.idx + 1), extra)
				}, _('Show')) : '-');
			}

			return cells;
		});

		const table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr table-titles' },
				header.map((h) => E('th', { 'class': 'th' }, h)))
		].concat(rows.map((cells) => E('tr', { 'class': 'tr' },
			cells.map((c, i) => E('td', { 'class': 'td', 'data-title': header[i] }, c))))));

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('Ports')),
			table,
			E('p', {}, _('Total power drawn: %s').format(formatWatts(total)))
		]);
	},

	renderFirmware(fw, installer, ready, disabled) {
		const body = [
			E('h3', {}, _('PoE controller firmware')),
			E('p', {}, [
				_('This switch uses a Realtek RTL8238B PoE controller, which needs firmware that cannot be distributed with OpenWrt.'),
				' ',
				_('Download the current UniFi Switch Flex (USF5P) firmware from Ubiquiti and upload it here. The PoE controller firmware is extracted from it and kept across system upgrades; the uploaded image is deleted afterwards.')
			]),
			makeTable([
				[ _('Firmware file'), fw
					? _('Installed (%1024.2mB, %s)').format(fw.size, new Date(fw.mtime * 1000).toLocaleString())
					: _('Not installed') ]
			])
		];
		const buttons = [];

		if (installer)
			buttons.push(E('button', {
				'class': 'btn cbi-button-action important',
				'click': ui.createHandlerFn(this, 'handleUpload')
			}, fw ? _('Replace firmware…') : _('Upload image…')));
		else
			body.push(E('p', {}, E('em', {},
				_('Install the rtl8238b-fw-install package to upload the firmware.'))));

		if (fw && !ready && !disabled)
			buttons.push(' ', E('button', {
				'class': 'btn cbi-button-positive',
				'click': ui.createHandlerFn(this, 'handleEnable')
			}, _('Load firmware and enable PoE')));

		if (fw && !ready && disabled)
			body.push(E('p', {}, E('em', {},
				_('The firmware is loaded when PoE is enabled in /etc/config/poemgr.'))));

		if (buttons.length)
			body.push(E('div', { 'class': 'cbi-page-actions' }, buttons));

		return E('div', { 'class': 'cbi-section' }, body);
	},

	refresh() {
		uci.unload('poemgr');

		return this.load().then((data) => {
			dom.content(this.statusNode, this.renderStatus(data));
			return data;
		});
	},

	showReadings(title, readings) {
		ui.showModal(title, [
			makeTable(readings),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close'))
			])
		]);
	},

	showOutput(title, text, buttons) {
		ui.showModal(title, [
			E('pre', { 'style': 'white-space:pre-wrap' }, text.trim() || _('No output')),
			E('div', { 'class': 'right' }, buttons || [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close'))
			])
		]);
	},

	cleanup() {
		return L.resolveDefault(fs.remove(FW_UPLOAD_PATH), null);
	},

	install(force) {
		poll.stop();
		ui.showModal(_('Installing firmware…'), [
			E('p', { 'class': 'spinning' },
				_('Extracting the PoE controller firmware from the uploaded image. This takes about ten seconds.'))
		]);

		const args = force ? [ '-f', FW_UPLOAD_PATH ] : [ FW_UPLOAD_PATH ];

		return fs.exec_direct(FW_INSTALL_CMD, args, 'text', false, true).then((out) => {
			if (/^installed /m.test(out)) {
				return this.cleanup().then(() => this.refresh()).then(() => {
					this.showOutput(_('Firmware installed'), out);
				});
			}

			if (!force && /unknown firmware/.test(out)) {
				this.showOutput(_('Unknown firmware'), [
					out.trim(), '',
					_('The firmware in this image has not been tested with OpenWrt. The message above lists the releases known to work. Install this one only if you are sure the image is meant for this switch.')
				].join('\n'), [
					E('button', {
						'class': 'btn',
						'click': () => this.cleanup().then(ui.hideModal)
					}, _('Cancel')), ' ',
					E('button', {
						'class': 'btn cbi-button-negative important',
						'click': ui.createHandlerFn(this, 'install', true)
					}, _('Install anyway'))
				]);
				return;
			}

			return this.cleanup().then(() => {
				this.showOutput(_('Installation failed'), out);
			});
		}).catch((e) => {
			return this.cleanup().then(() => {
				ui.hideModal();
				ui.addNotification(null, E('p', _('Installation failed: %s').format(e.message)), 'error');
			});
		}).finally(() => poll.start());
	},

	handleUpload(ev) {
		return ui.uploadFile(FW_UPLOAD_PATH, ev.target)
			.then(() => this.install(false))
			.catch((e) => {
				ui.addNotification(null, E('p', _('Upload failed: %s').format(e.message)), 'error');
				return this.cleanup();
			});
	},

	handleEnable() {
		poll.stop();
		ui.showModal(_('Enabling PoE…'), [
			E('p', { 'class': 'spinning' },
				_('Loading the firmware into the PoE controller and applying the PoE configuration. This takes about half a minute.'))
		]);

		return fs.exec_direct(POEMGR_INIT, [ 'reload' ], 'text', false, true)
			/* give connected devices a moment to be detected and powered */
			.then((out) => new Promise((resolve) => window.setTimeout(resolve, 5000)).then(() => out))
			.then((out) => this.refresh().then((data) => {
				const poe = data[0];

				if (!poe || poe.ready === false)
					this.showOutput(_('PoE is not running'), [
						_('The PoE controller did not come up. Look at the system log for details.'),
						out.trim()
					].join('\n\n'));
				else if (out.trim())
					this.showOutput(_('PoE configuration applied'), out);
				else
					ui.hideModal();
			}))
			.catch((e) => {
				ui.hideModal();
				ui.addNotification(null, E('p', _('Enabling PoE failed: %s').format(e.message)), 'error');
			})
			.finally(() => poll.start());
	},

	render(data) {
		this.statusNode = E('div', {}, this.renderStatus(data));

		poll.add(() => this.refresh(), 5);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('PoE')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Status of the Power over Ethernet outputs managed by poemgr.')),
			this.statusNode
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
