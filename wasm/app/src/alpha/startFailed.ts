/**
 * A file of the start did not arrive: the network failed for a moment, or an update removed the files this tab asks
 * for. The page is written by hand here, since no other file can be counted on. The gated and the open entry share it,
 * and so does the crash page, for when it fails as well.
 */
export function showStartFailure(error: unknown, text = 'WebOrca could not be loaded. Check your connection, then reload the page.') {
  console.error('[WebOrca]', text, error);
  const root = document.getElementById('root')!;
  root.innerHTML = '<div role="alert" style="margin:auto;padding:24px;text-align:center;font-family:system-ui,sans-serif">' +
    `<p>${text}</p>` +
    '<button type="button" style="font:inherit;padding:8px 16px">Reload</button></div>';
  root.querySelector('button')!.onclick = () => location.reload();
}
