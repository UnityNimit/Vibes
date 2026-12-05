export type AccentTheme = 'blue' | 'white' | 'red' | 'pink' | 'purple' | 'violet' | 'rose' | 'emerald' | 'amber' | 'cyan';

export interface ThemeOption {
  id: AccentTheme;
  name: string;
  bg: string;
  contrast: string;
}

export const THEMES: ThemeOption[] = [
  { id: 'blue', name: 'Blue', bg: '#3b82f6', contrast: '#ffffff' },
  { id: 'white', name: 'White', bg: '#ffffff', contrast: '#000000' },
  { id: 'red', name: 'Red', bg: '#ef4444', contrast: '#ffffff' },
  { id: 'pink', name: 'Pink', bg: '#ec4899', contrast: '#ffffff' },
  { id: 'purple', name: 'Purple', bg: '#a855f7', contrast: '#ffffff' },
];

class SettingsState {
  autoSave = $state<boolean>(true);
  showSettings = $state<boolean>(false);
  accentTheme = $state<AccentTheme>('white');
  experimentalUi = $state<boolean>(false);

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const storedAutoSave = localStorage.getItem('vibes_auto_save');
        if (storedAutoSave !== null) {
          this.autoSave = storedAutoSave === 'true';
        }

        const storedTheme = localStorage.getItem('vibes_accent_theme') as AccentTheme | null;
        if (storedTheme && THEMES.some(t => t.id === storedTheme)) {
          this.accentTheme = storedTheme;
        }
        this.applyTheme(this.accentTheme);

        const storedExp = localStorage.getItem('vibes_experimental_ui');
        if (storedExp !== null) {
          this.experimentalUi = storedExp === 'true';
        }
        this.applyExperimentalUi(this.experimentalUi);
      } catch (_) {}
    }
  }

  setExperimentalUi(val: boolean) {
    this.experimentalUi = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_experimental_ui', String(this.experimentalUi));
      this.applyExperimentalUi(this.experimentalUi);
    }
  }

  toggleExperimentalUi() {
    this.setExperimentalUi(!this.experimentalUi);
  }

  private applyExperimentalUi(val: boolean) {
    if (typeof document !== 'undefined') {
      if (val) {
        document.documentElement.setAttribute('data-experimental-ui', 'true');
      } else {
        document.documentElement.removeAttribute('data-experimental-ui');
      }
    }
  }

  setAutoSave(val: boolean) {
    this.autoSave = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_auto_save', String(this.autoSave));
    }
  }

  toggleAutoSave() {
    this.setAutoSave(!this.autoSave);
  }

  setAccentTheme(theme: AccentTheme) {
    this.accentTheme = theme;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_accent_theme', theme);
      this.applyTheme(theme);
    }
  }

  private applyTheme(theme: AccentTheme) {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-accent', theme);
    }
  }
}

export const settings = new SettingsState();
