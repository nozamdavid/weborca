import { authorizeApp } from './bootstrap';

export async function enterApp() {
  const start = () => import('../appEntry').then(({ start }) => start());
  let open = false;
  try {
    const response = await fetch('/_alpha/config', { cache: 'no-store' });
    const config = await response.json();
    open = response.ok && (config.enabled === false ||
      (config.guestSlicer === true && /^\/slicer(?:\/(?:models|prepare|preview|device))?\/?$/.test(location.pathname)));
  } catch { /* Fall back to the invitation screen when configuration is unavailable. */ }
  // Outside the `try`: an app that does not load is no reason to ask for an invite.
  await (open ? start() : authorizeApp(start));
}
