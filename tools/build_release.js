#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Builds MGU Store release artifacts into dist/:
 *  - Syncs shader/snow.frag -> apps/bmw_snow/src/snow_shader.js
 *  - Packs apps/bmw_snow -> dist/bmw_snow@<version>.src.tgz (build: "unit")
 *  - Packs native/bmw-snow-overlay -> dist/bmw-snow-overlay@<version>.tgz (if binary built)
 *  - Copies dist/bmw_snow.png icon
 *  - Writes dist/catalog.json (MGU Store schema 2)
 *
 * Usage:
 *   node tools/build_release.js [--app-only]
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const link = require('./oap_link.js');
const { buildArtifact } = require('./tool_artifact.js');

const REPO = path.resolve(__dirname, '..');
const DIST = path.join(REPO, 'dist');
const APP_DIR = path.join(REPO, 'apps', 'bmw_snow');
const TOOL_DIR = path.join(REPO, 'native', 'bmw-snow-overlay');
const SHADER_FILE = path.join(REPO, 'shader', 'snow.frag');
const KOMBI_SHADER_FILE = path.join(REPO, 'shader', 'snow_kombi.frag');
const SHADER_JS = path.join(APP_DIR, 'src', 'snow_shader.js');
const ICON_SRC = path.join(APP_DIR, 'package', 'rhmiData', 'variantGroups', 'Common', 'images', 'bmw_snow_icon.png');

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function syncShaderJs() {
    const src = fs.readFileSync(SHADER_FILE, 'utf8');
    const kombiSrc = fs.readFileSync(KOMBI_SHADER_FILE, 'utf8');
    const out = '// SPDX-License-Identifier: GPL-3.0-or-later\n' +
        '// Generated from shader/snow.frag and shader/snow_kombi.frag\n' +
        '"use strict";\n\n' +
        'module.exports = {\n' +
        '    SNOW_FRAG_SRC: ' + JSON.stringify(src) + ',\n' +
        '    SNOW_KOMBI_FRAG_SRC: ' + JSON.stringify(kombiSrc) + ',\n' +
        '};\n';
    fs.writeFileSync(SHADER_JS, out, 'utf8');
}

function main() {
    const appOnly = process.argv.indexOf('--app-only') >= 0;
    fs.mkdirSync(DIST, { recursive: true });
    syncShaderJs();

    const repoSlug = process.env.GITHUB_REPOSITORY || 'mosherc/bmw-apps';
    const releaseBaseUrl = `https://github.com/${repoSlug}/releases/download/catalog`;

    /* 1. Pack bmw_snow OAP unit-build source package */
    const appManifest = link.readManifest(APP_DIR);
    const appRel = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'release.json'), 'utf8'));
    const appArchiveName = `${appManifest.id}@${appManifest.version}.tgz`;
    const appArchivePath = path.join(DIST, appArchiveName);
    const members = link.packSource(APP_DIR, appArchivePath);

    /* Copy icon for catalog */
    const iconName = 'bmw_snow.png';
    const iconDist = path.join(DIST, iconName);
    fs.copyFileSync(ICON_SRC, iconDist);

    const components = [];

    /* 2. Pack native bmw-snow-overlay tool (if compiled binary is present) */
    const toolBin = path.join(TOOL_DIR, 'build', 'target', 'bmw-snow-overlay');
    const hasTool = !appOnly && fs.existsSync(toolBin);
    if (hasTool) {
        const toolFile = buildArtifact(TOOL_DIR, DIST);
        const toolComp = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'component.json'), 'utf8'));
        const toolName = path.basename(toolFile);
        components.push({
            id: toolComp.id,
            kind: 'tool',
            title: toolComp.title,
            description: toolComp.description,
            version: toolComp.version,
            artifact: {
                name: toolName,
                size: fs.statSync(toolFile).size,
                sha256: sha256File(toolFile),
                url: `${releaseBaseUrl}/${toolName}`,
            },
            requires: toolComp.requires,
            optional: !!toolComp.optional,
            uninstallable: true,
            mguHmi: toolComp.mguHmi || ['ID7'],
            highest: toolComp.version,
        });
    } else if (!appOnly) {
        console.warn('NOTE: native/bmw-snow-overlay/build/target/bmw-snow-overlay not found; building app-only catalog.');
    }

    const appRequires = Object.assign({}, appRel.requires || {});
    if (!hasTool) {
        delete appRequires['bmw-snow-overlay'];
    }

    components.push({
        id: appRel.id,
        kind: 'app',
        title: appRel.title,
        description: appRel.description,
        version: appRel.version,
        icon: iconName,
        iconSha256: sha256File(iconDist),
        artifact: {
            name: appArchiveName,
            size: fs.statSync(appArchivePath).size,
            sha256: sha256File(appArchivePath),
            url: `${releaseBaseUrl}/${appArchiveName}`,
        },
        build: 'unit',
        requires: appRequires,
        uninstallable: true,
        mguHmi: appRel.mguHmi || ['ID7'],
        highest: appRel.version,
    });

    const catalog = {
        schema: 2,
        components: components,
    };
    const catPath = path.join(DIST, 'catalog.json');
    fs.writeFileSync(catPath, JSON.stringify(catalog, null, 2) + '\n', 'utf8');

    console.log(JSON.stringify({
        catalog: catPath,
        appMembers: members.length,
        includedNativeTool: hasTool,
        components: components.map((c) => `${c.id}@${c.version} (${c.kind})`),
    }, null, 2));
}

main();
