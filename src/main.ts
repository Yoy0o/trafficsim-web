import './ui/styles.css';
import 'uplot/dist/uPlot.min.css';
import { App } from './ui/app';

// Entry point. Everything heavy is behind the worker boundary, so first paint
// only waits on the renderer and the panels.
const app = new App();
app.start();

// Development handle, for driving the app from the console (e.g.
// `trafficsim.importCaseText(json)`); stripped from production builds.
if (import.meta.env.DEV) (window as unknown as { trafficsim: App }).trafficsim = app;
