import './styles/core.css';
import './styles/intro.css';
import { lateFeatures } from './core.js';
import './features/intro.js';

// The globe and its opening come first; the moon, clouds, time bar and ground view follow.
lateFeatures(() => import('./extras.js'));
