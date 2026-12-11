// Loaded in <head> so a saved theme applies before first paint, with no wrong-colour flash.
{
  const root = document.documentElement;
  const themes = { system: 'Match system', light: 'Light', dark: 'Dark' };
  const nextTheme = { system: 'light', light: 'dark', dark: 'system' };
  root.dataset.theme = localStorage.getItem('theme') ?? 'system';

  document.addEventListener('DOMContentLoaded', () => {
    const toggle = document.getElementById('theme-toggle');
    const label = () => {
      const theme = root.dataset.theme;
      toggle.title = `Theme: ${themes[theme]}. Switch to ${themes[nextTheme[theme]].toLowerCase()}.`;
      toggle.setAttribute('aria-label', toggle.title);
    };
    label();
    toggle.addEventListener('click', () => {
      const theme = nextTheme[root.dataset.theme];
      if (theme === 'system') localStorage.removeItem('theme');
      else localStorage.setItem('theme', theme);
      root.dataset.theme = theme;
      label();
    });
  });
}
