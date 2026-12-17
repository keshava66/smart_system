// navigator.platform is on its way out. Chromium has userAgentData, the
// others still put the OS in the user agent string.
const osName = () => {
  if (typeof navigator === 'undefined') return '';
  return navigator.userAgentData?.platform || navigator.userAgent || '';
};

export const isMac = /Mac|iPhone|iPad|iPod|macOS/i.test(osName());

// The modifier key as people see it on their keyboard.
export const MOD_KEY = isMac ? '⌘' : 'Ctrl';
