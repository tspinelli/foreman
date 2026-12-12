import { setPageClock } from './page-layout.ts';

const fixed = process.env.FOREMAN_FIXED_NOW;
if (fixed && Number.isFinite(Number(fixed))) setPageClock(Number(fixed), true);
