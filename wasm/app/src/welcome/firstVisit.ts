const WELCOME_SEEN_KEY = 'weborca.welcome-seen';

// These records existed before the welcome screen and indicate prior use.
// Check before app startup can persist a default printer setup.
const VISITOR_KEYS = [
  WELCOME_SEEN_KEY,
  'orca.wizard',
  'orca.wizard-dismissed',
  'orcaslicer_preferences_v1',
  'orca.lastSetup',
  'orca_recent_files',
];

export function shouldShowWelcome(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return !VISITOR_KEYS.some(key => localStorage.getItem(key) !== null);
  } catch {
    // Without readable storage we cannot reliably identify a new visitor.
    return false;
  }
}

export function recordWelcomeSeen(): void {
  try {
    localStorage.setItem(WELCOME_SEEN_KEY, '1');
  } catch {
    // The current session can continue when storage becomes unavailable.
  }
}
