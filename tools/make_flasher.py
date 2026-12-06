#!/usr/bin/env python3
"""Build the browser flasher site (ESP Web Tools) from a release's files.

Usage: make_flasher.py <input_dir> <output_dir> <version>

<input_dir> holds, from one CI build: esp-miner-<model>.bin, esp-miner-factory-<model>-<ver>.bin (any one
per model, used only to take the bootloader and partition table from) and www.bin.

The parts are written as separate files at their own addresses and NOTHING is written over the settings
area (0x9000-0xEFFF), so flashing keeps Wi-Fi, pool and other settings. Only the ota-data area is cleared so
the freshly flashed firmware is the one that boots.
"""
import glob, json, os, re, shutil, sys

inp, out, ver = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out, exist_ok=True)
www = os.path.join(inp, 'www.bin')
assert os.path.getsize(www) == 3 * 1024 * 1024, 'www.bin must be exactly 3 MiB'
shutil.copy(www, os.path.join(out, 'www.bin'))
open(os.path.join(out, 'otadata_blank.bin'), 'wb').write(b'\xff' * 0x2000)

models = []
for fac in sorted(glob.glob(os.path.join(inp, 'esp-miner-factory-*.bin'))):
    m = re.match(r'esp-miner-factory-(.+)-(?:[0-9a-f]{6,}|v[0-9][^/]*)\.bin$', os.path.basename(fac))
    if not m:
        continue
    model = m.group(1)
    app = os.path.join(inp, 'esp-miner-%s.bin' % model)
    if not os.path.exists(app):
        continue
    b = open(fac, 'rb').read()
    assert b[0] == 0xE9 and b[0x8000:0x8002] == b'\xaa\x50' and b[0x10000] == 0xE9, 'unexpected factory layout'
    slug = re.sub(r'[^A-Za-z0-9]+', '-', model.replace('+', 'p')).strip('-')
    open(os.path.join(out, 'bootloader-%s.bin' % slug), 'wb').write(b[0:0x8000].rstrip(b'\xff'))
    open(os.path.join(out, 'partitions-%s.bin' % slug), 'wb').write(b[0x8000:0x9000].rstrip(b'\xff'))
    shutil.copy(app, os.path.join(out, 'firmware-%s.bin' % slug))
    manifest = {
        'name': 'NerdQAxe firmware %s (%s)' % (ver, model),
        'version': ver,
        'new_install_prompt_erase': False,
        'builds': [{'chipFamily': 'ESP32-S3', 'parts': [
            {'path': 'bootloader-%s.bin' % slug, 'offset': 0x0},
            {'path': 'partitions-%s.bin' % slug, 'offset': 0x8000},
            {'path': 'firmware-%s.bin' % slug, 'offset': 0x10000},
            {'path': 'www.bin', 'offset': 0x410000},
            {'path': 'otadata_blank.bin', 'offset': 0xF10000},
        ]}],
    }
    json.dump(manifest, open(os.path.join(out, 'manifest-%s.json' % slug), 'w'), indent=2)
    models.append((model, slug))

assert models, 'no models found'
tpl = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'docs', 'flasher', 'index.html')).read()
opts = '\n'.join('        <option value="manifest-%s.json">%s</option>' % (s, m) for m, s in models)
open(os.path.join(out, 'index.html'), 'w').write(tpl.replace('<!--MODELS-->', opts).replace('{{VERSION}}', ver))
print('built', len(models), 'models for version', ver)
