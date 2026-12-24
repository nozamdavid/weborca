// Controls that several suites use the way a user reaches them.

/** Clicks a canvas tool. A tool that does not fit in the toolbar is in its More menu. */
export async function clickTool(page, selector) {
  await openToolMenu(page, selector);
  await page.click(selector);
}

/** Makes a canvas tool visible, opening the More menu when it is there. */
export async function openToolMenu(page, selector) {
  await page.waitForSelector('#plate-toolbar button');
  if (!await page.locator(selector).isVisible()) await page.click('#tool-more-btn');
  await page.waitForSelector(selector);
}

/** Opens a menu of the top bar. In a narrow window the menus are inside More. */
export async function openMenu(page, menu) {
  const label = page.locator('.topbar-menu-items .menu-label', { hasText: menu });
  if (!await label.isVisible()) await page.locator('.topbar summary', { hasText: 'More' }).click();
  await label.click();
}

/** Chooses an entry of a menu in the top bar, such as Calibration > Flow rate... */
export async function chooseMenu(page, menu, entry) {
  await openMenu(page, menu);
  await page.locator('.menu-popup > button', { hasText: entry }).click();
}
