// Run in the browser console on a loaded Foreman demo page at 390 CSS pixels.
{
  const page = document.documentElement;
  if (window.innerWidth !== 390) throw new Error("Set the viewport to 390 pixels and run again.");
  const overflow = Math.max(page.scrollWidth, document.body.scrollWidth) - page.clientWidth;
  if (overflow > 0) throw new Error(`${location.pathname} scrolls sideways by ${overflow}px.`);
  console.info(`${location.pathname} fits the 390px viewport.`);
}
