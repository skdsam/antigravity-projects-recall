const fs = require('fs');
const path = require('path');

// Map VS Code theme color names to readable light/dark hex colors for SVG rendering
const COLOR_MAP = {
    'charts.blue': { dark: '#3794ff', light: '#1a85ff' },
    'charts.red': { dark: '#f14c4c', light: '#e51400' },
    'charts.green': { dark: '#89d185', light: '#388a34' },
    'charts.yellow': { dark: '#cca700', light: '#bf8803' },
    'charts.orange': { dark: '#d18616', light: '#d18616' },
    'charts.purple': { dark: '#b180d7', light: '#652d90' },
    'charts.lines': { dark: '#8c8c8c', light: '#6c6c6c' },
    'errorForeground': { dark: '#f48771', light: '#e51400' },
    'editorWarning.foreground': { dark: '#cca700', light: '#bf8803' },
    'editorInfo.foreground': { dark: '#3794ff', light: '#1a85ff' },
    'foreground': { dark: '#cccccc', light: '#424242' },
    'terminal.ansiCyan': { dark: '#11a8cd', light: '#0598bc' },
    'terminal.ansiMagenta': { dark: '#bc3fbc', light: '#bc05bc' },
    'terminal.ansiGreen': { dark: '#0dbc79', light: '#00bc00' },
    'terminal.ansiRed': { dark: '#cd3131', light: '#cd3131' },
    'terminal.ansiYellow': { dark: '#e5e510', light: '#949800' },
    'terminal.ansiBlue': { dark: '#2472c8', light: '#0451a5' },
    'terminal.ansiWhite': { dark: '#e5e5e5', light: '#555555' },
    'terminal.ansiBlack': { dark: '#666666', light: '#222222' },
    'terminal.ansiBrightRed': { dark: '#f14c4c', light: '#cd3131' },
    'terminal.ansiBrightGreen': { dark: '#23d18b', light: '#14ce14' },
    'terminal.ansiBrightYellow': { dark: '#f5f543', light: '#b5ba00' },
    'terminal.ansiBrightBlue': { dark: '#3b8eea', light: '#0451a5' },
    'terminal.ansiBrightMagenta': { dark: '#d670d6', light: '#bc05bc' },
    'terminal.ansiBrightCyan': { dark: '#29b8db', light: '#0598bc' },
    'terminal.ansiBrightWhite': { dark: '#ffffff', light: '#333333' },
    'terminal.ansiBrightBlack': { dark: '#767676', light: '#666666' },
    'gitDecoration.addedResourceForeground': { dark: '#81b88b', light: '#587c0c' },
    'gitDecoration.modifiedResourceForeground': { dark: '#e2c08d', light: '#895503' },
    'gitDecoration.deletedResourceForeground': { dark: '#c74e39', light: '#ad0707' },
    'gitDecoration.untrackedResourceForeground': { dark: '#73c991', light: '#007100' },
    'gitDecoration.ignoredResourceForeground': { dark: '#8c8c8c', light: '#8e8e90' },
    'gitDecoration.conflictingResourceForeground': { dark: '#e4676b', light: '#ad0707' },
    'gitDecoration.submoduleResourceForeground': { dark: '#8db9e2', light: '#1258a7' }
};

// Clean 16x16 SVG inner shapes (rendered scaled into upper-left 11x11 when badged with GitHub)
const ICON_SHAPES = {
    'symbol-folder': '<path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h3.2l1.4 1.5H13a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 13 13H3a1.5 1.5 0 0 1-1.5-1.5V3z"/>',
    'root-folder': '<path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h3.2l1.4 1.5H13a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 13 13H3a1.5 1.5 0 0 1-1.5-1.5V3z"/>',
    'package': '<path d="M8 1.2L2 4.4v7.2L8 14.8l6-3.2V4.4L8 1.2zm0 1.7l4.2 2.2L8 7.3 3.8 5.1 8 2.9zM3.4 6.4l3.9 2.1v4.4l-3.9-2.1V6.4zm9.2 4.4l-3.9 2.1V8.5l3.9-2.1v4.4z"/>',
    'symbol-interface': '<rect x="1.5" y="2" width="13" height="12" rx="2" fill="none" stroke="CURRENT" stroke-width="1.6"/><text x="8" y="11" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="7.2" font-weight="700">TS</text>',
    'symbol-method': '<path d="M8 1.5c-2.8 0-3 1.2-3 2.5v1.3h3.1v.7H4c-1.5 0-2.5 1-2.5 2.7 0 1.6.9 2.7 2.4 2.7h1.1V9.8c0-1.3 1-2.3 2.4-2.3h2.8c1.1 0 2-.9 2-2V4c0-1.4-1.2-2.5-4.2-2.5zm-1.6 1.4a.7.7 0 1 1 0 1.4.7.7 0 0 1 0-1.4z"/><path d="M11.6 6.2H10.5v1.6c0 1.3-1 2.3-2.4 2.3H5.3c-1.1 0-2 .9-2 2v1.4c0 1.4 1.3 2 4.2 2 2.8 0 3.1-1.1 3.1-2.4v-1.4H7.5v-.7h4.2c1.4 0 2.3-1 2.3-2.6 0-1.5-.8-2.2-2.4-2.2zm-2 6.8a.7.7 0 1 1 0 1.4.7.7 0 0 1 0-1.4z"/>',
    'globe': '<circle cx="8" cy="8" r="6" fill="none" stroke="CURRENT" stroke-width="1.4"/><ellipse cx="8" cy="8" rx="2.7" ry="6" fill="none" stroke="CURRENT" stroke-width="1.2"/><line x1="2" y1="8" x2="14" y2="8" stroke="CURRENT" stroke-width="1.2"/>',
    'tools': '<path d="M13.5 4.2a3.3 3.3 0 0 1-4.3 4.3L4.4 13.3a1.2 1.2 0 0 1-1.7-1.7l4.8-4.8a3.3 3.3 0 0 1 4.3-4.3L10 4.3l1.7 1.7 1.8-1.8z"/>',
    'symbol-class': '<polygon points="8,1.5 14,5 14,11 8,14.5 2,11 2,5" fill="none" stroke="CURRENT" stroke-width="1.5"/><circle cx="8" cy="8" r="2.2"/>',
    'code': '<path d="M5.6 4.2L1.8 8l3.8 3.8 1-1L3.9 8l2.7-2.8-1-1zm4.8 0l-1 1L12.1 8l-2.7 2.8 1 1L14.2 8l-3.8-3.8z"/>',
    'symbol-namespace': '<rect x="2" y="2" width="12" height="12" rx="2" fill="none" stroke="CURRENT" stroke-width="1.5"/><text x="8" y="10.8" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="7" font-weight="700">C#</text>',
    'coffee': '<path d="M3 4.5h7.5v5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-5zm7.5 1h1.3a1.7 1.7 0 0 1 0 3.4h-1.3V5.5zM2.5 13.5h8.5v1.2H2.5z"/>',
    'vm': '<rect x="2" y="2.5" width="12" height="8.5" rx="1.2" fill="none" stroke="CURRENT" stroke-width="1.4"/><line x1="5" y1="13.5" x2="11" y2="13.5" stroke="CURRENT" stroke-width="1.4"/><line x1="8" y1="11" x2="8" y2="13.5" stroke="CURRENT" stroke-width="1.4"/>',
    'file-code': '<path d="M3.5 1.5h6l3 3v10h-9v-13zm5.5 1.5v2.5h2.5L9 3z"/>',
    'device-mobile': '<rect x="4" y="1.5" width="8" height="13" rx="1.5" fill="none" stroke="CURRENT" stroke-width="1.4"/><circle cx="8" cy="12" r="0.9"/>',
    'ruby': '<polygon points="4,2 12,2 14.5,6 8,14 1.5,6" fill="none" stroke="CURRENT" stroke-width="1.4"/>',
    'rocket': '<path d="M9.5 2C12 2 14 2.5 14 2.5S14 4.5 14 7c0 2-1.8 4-3.8 5.2l-1.5 1.8-1-2.6L4.6 8.3l-2.6-1 1.8-1.5C5 3.8 7 2 9.5 2zm.5 4a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z"/>',
    'star': '<polygon points="8,1.5 10,5.8 14.6,6.4 11.2,9.6 12.1,14.2 8,11.9 3.9,14.2 4.8,9.6 1.4,6.4 6,5.8"/>',
    'heart': '<path d="M8 13.8S2 9.8 2 5.6A3.2 3.2 0 0 1 8 3.9a3.2 3.2 0 0 1 6 1.7c0 4.2-6 8.2-6 8.2z"/>',
    'terminal': '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="CURRENT" stroke-width="1.4"/><path d="M4.2 5.8L6.8 8 4.2 10.2" fill="none" stroke="CURRENT" stroke-width="1.4"/><line x1="7.8" y1="10.2" x2="11.5" y2="10.2" stroke="CURRENT" stroke-width="1.4"/>',
    'database': '<ellipse cx="8" cy="4" rx="5" ry="2" fill="none" stroke="CURRENT" stroke-width="1.4"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4" fill="none" stroke="CURRENT" stroke-width="1.4"/>',
    'cloud': '<path d="M4.5 12.5h7.2a2.8 2.8 0 0 0 .5-5.5A4 4 0 0 0 4.5 6a3 3 0 0 0 0 6.5z"/>',
    'repo': '<path d="M3 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zm1.5 2v7h6.5V4H4.5z"/>',
    'beaker': '<path d="M5.5 2h5v1.3h-1v3.2l3.3 5.5A1.2 1.2 0 0 1 11.8 14H4.2a1.2 1.2 0 0 1-1-1.9l3.3-5.6V3.3h-1V2z"/>',
    'flask': '<path d="M5.5 2h5v1.3h-1v3.2l3.3 5.5A1.2 1.2 0 0 1 11.8 14H4.2a1.2 1.2 0 0 1-1-1.9l3.3-5.6V3.3h-1V2z"/>',
    'flame': '<path d="M8.5 1.5C8.5 4.5 6 5.8 6 8.3a2 2 0 0 0 4 0c0-1 .5-1.9 1.2-2.6 1.2 1.2 1.8 2.6 1.8 4.1a5 5 0 0 1-10 0c0-3.2 2.4-5.4 5.5-8.3z"/>',
    'zap': '<polygon points="9,1.5 3.5,9 7.8,9 6.8,14.5 12.5,7 8.2,7"/>',
    'lock': '<rect x="3" y="7" width="10" height="7" rx="1.2"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="CURRENT" stroke-width="1.5"/>',
    'shield': '<path d="M8 1.5L2.5 4v4c0 3.2 2.3 5.6 5.5 6.5 3.2-.9 5.5-3.3 5.5-6.5V4L8 1.5z"/>',
    'gear': '<circle cx="8" cy="8" r="2.5" fill="none" stroke="CURRENT" stroke-width="1.5"/><circle cx="8" cy="8" r="5.2" fill="none" stroke="CURRENT" stroke-width="1.4" stroke-dasharray="2.2 1.8"/>',
    'server': '<rect x="2" y="2.5" width="12" height="4.2" rx="1" fill="none" stroke="CURRENT" stroke-width="1.4"/><rect x="2" y="9" width="12" height="4.2" rx="1" fill="none" stroke="CURRENT" stroke-width="1.4"/>',
    'book': '<path d="M2.5 3h4.5a1.5 1.5 0 0 1 1 1.4v9.1a1.5 1.5 0 0 0-1-.5H2.5V3zm11 0H9a1.5 1.5 0 0 0-1 1.4v9.1a1.5 1.5 0 0 1 1-.5h4.5V3z"/>',
    'library': '<rect x="2.5" y="2.5" width="2.5" height="11" rx=".6"/><rect x="6.7" y="2.5" width="2.5" height="11" rx=".6"/><rect x="11" y="2.5" width="2.5" height="11" rx=".6"/>',
    'bug': '<ellipse cx="8" cy="9" rx="3.5" ry="4.5"/><circle cx="8" cy="3.8" r="1.7"/>',
    'archive': '<rect x="2" y="2.5" width="12" height="3" rx=".8"/><path d="M3 6.5h10v6.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6.5z"/>',
    'github': '<path d="M8 1.5a6.5 6.5 0 0 0-2.05 12.67c.32.06.44-.14.44-.31v-1.1c-1.81.39-2.19-.87-2.19-.87-.3-.75-.72-.95-.72-.95-.59-.4.04-.4.04-.4.65.05 1 .67 1 .67.58.99 1.52.7 1.89.54.06-.42.23-.7.41-.86-1.44-.16-2.96-.72-2.96-3.22 0-.71.25-1.29.67-1.75-.07-.16-.29-.82.06-1.72 0 0 .55-.18 1.79.67a6.2 6.2 0 0 1 3.26 0c1.24-.85 1.79-.67 1.79-.67.35.9.13 1.56.06 1.72.42.46.67 1.04.67 1.75 0 2.5-1.52 3.05-2.97 3.21.23.2.44.6.44 1.21v1.79c0 .17.12.37.44.31A6.5 6.5 0 0 0 8 1.5z"/>'
};

function resolveColorHex(colorId, theme) {
    if (colorId && COLOR_MAP[colorId]) {
        return COLOR_MAP[colorId][theme];
    }
    return theme === 'dark' ? '#c5c5c5' : '#424242';
}

/**
 * Build a crisp 16x16 dual SVG combining the project/tech icon (upper-left)
 * with a high-contrast GitHub Octocat corner badge (bottom-right).
 */
function buildGitHubBadgedSvg(iconId, colorId, theme = 'dark') {
    const fg = resolveColorHex(colorId, theme);
    const rawShape = ICON_SHAPES[iconId] || ICON_SHAPES['symbol-folder'];
    const shape = rawShape.replace(/CURRENT/g, fg);

    // High-contrast GitHub circular badge in bottom-right corner
    const badgeBg = theme === 'dark' ? '#1e1e1e' : '#ffffff';
    const badgeRing = theme === 'dark' ? '#ffffff' : '#24292f';
    const octocatFill = theme === 'dark' ? '#ffffff' : '#24292f';

    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">',
        `  <g transform="translate(0,0) scale(0.72)" fill="${fg}">${shape}</g>`,
        `  <circle cx="11.5" cy="11.5" r="4.3" fill="${badgeBg}" stroke="${badgeRing}" stroke-width="0.7"/>`,
        `  <g transform="translate(8,8) scale(0.4375)" fill="${octocatFill}">`,
        '    <path d="M8 0.8A7.2 7.2 0 0 0 5.72 14.83c.36.07.49-.16.49-.35v-1.22c-2 .44-2.43-.96-2.43-.96-.33-.83-.8-1.05-.8-1.05-.65-.45.05-.44.05-.44.72.05 1.1.74 1.1.74.64 1.1 1.69.78 2.1.6.06-.47.25-.78.46-.96-1.6-.18-3.28-.8-3.28-3.57 0-.79.28-1.43.74-1.94-.07-.18-.32-.91.07-1.9 0 0 .61-.2 1.98.74a6.9 6.9 0 0 1 3.62 0c1.37-.94 1.98-.74 1.98-.74.39.99.14 1.72.07 1.9.46.51.74 1.15.74 1.94 0 2.78-1.68 3.39-3.29 3.57.26.22.49.66.49 1.34v1.98c0 .19.13.42.49.35A7.2 7.2 0 0 0 8 0.8z"/>',
        '  </g>',
        '</svg>'
    ].join('\n');
}

/**
 * Return cached { light, dark } file paths for a GitHub-badged project icon.
 */
function ensureGitHubBadgedIconFiles(cacheDir, iconId, colorId) {
    const safeIcon = String(iconId || 'symbol-folder').replace(/[^a-z0-9_-]/gi, '_');
    const safeColor = String(colorId || 'default').replace(/[^a-z0-9_.-]/gi, '_');

    if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
    }

    const darkPath = path.join(cacheDir, `gh_${safeIcon}_${safeColor}_dark.svg`);
    const lightPath = path.join(cacheDir, `gh_${safeIcon}_${safeColor}_light.svg`);

    if (!fs.existsSync(darkPath)) {
        fs.writeFileSync(darkPath, buildGitHubBadgedSvg(iconId, colorId, 'dark'), 'utf8');
    }
    if (!fs.existsSync(lightPath)) {
        fs.writeFileSync(lightPath, buildGitHubBadgedSvg(iconId, colorId, 'light'), 'utf8');
    }

    return { light: lightPath, dark: darkPath };
}

module.exports = {
    COLOR_MAP,
    ICON_SHAPES,
    resolveColorHex,
    buildGitHubBadgedSvg,
    ensureGitHubBadgedIconFiles
};
