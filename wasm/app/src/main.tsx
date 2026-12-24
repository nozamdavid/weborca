import { showStartFailure } from './alpha/startFailed';

// Keep every app/engine import behind the optional authorization boundary.
const started: Promise<unknown> = import.meta.env.VITE_ALPHA_GATE_ENABLED === '1'
  ? import('./alpha/entry').then(({ enterApp }) => enterApp())
  : import('./appEntry').then(({ start }) => start());

started.catch(showStartFailure);
