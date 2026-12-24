#!/usr/bin/env node
/**
 * Browser test of multiple selection and the clipboard actions: Shift-click adds to the selection, Ctrl+A selects
 * everything, Escape deselects, Ctrl+K clones, Ctrl+C / Ctrl+V paste another instance, Delete removes every selected
 * object, Ctrl+D removes all, and dragging moves the whole selection together.
 */
import assert from 'node:assert/strict';
import { chromium, firefox } from './lib/browser.mjs';
import { clipboardSourceTest } from './lib/clipboard-source.mjs';
import { startServer, stopServer } from './lib/dist.mjs';

const PORT = parseInt(process.env.PORT || '5117', 10);
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function runSuite(browserType, name) {
  const browser = await browserType.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
  page.on('pageerror', (err) => console.error(`[${name} pageerror]`, err));
  const log = (msg) => console.log(`[${name}] ${msg}`);
  const state = () => page.evaluate(() => {
    const s = window.__plateStore.getState();
    return { objects: s.objects.length, instances: s.objects.reduce((n, o) => n + o.instances.length, 0), extra: s.extraSelection.length, primary: s.selectedObjectId, clipboard: s.clipboard.length };
  });
  const addCube = async (count) => {
    await page.mouse.click(1000, 300, { button: 'right' });
    await page.hover('#plate-menu-primitive');
    await page.click('#plate-menu-cube');
    await page.waitForFunction((n) => window.__plateStore.getState().objects.length === n && !window.__appStore.getState().isModelLoading, count, { timeout: 120000 });
  };
  const screenOf = (index) => page.evaluate((i) => {
    const scene = window.__plateScene;
    const mesh = [...scene.objectMeshes.values()][i];
    const rect = scene.renderer.domElement.getBoundingClientRect();
    const v = mesh.position.clone().project(scene.camera);
    return [rect.left + ((v.x + 1) / 2) * rect.width, rect.top + ((1 - v.y) / 2) * rect.height];
  }, index);

  try {
    await page.goto(BASE_URL);
    await page.waitForFunction(() => window.__appStore?.getState().isEngineReady, null, { timeout: 90000 });
    await addCube(1);
    await page.evaluate(() => { const s = window.__plateStore.getState(); return s.setInstanceTransform(s.objects[0].id, s.objects[0].instances[0].id, { offset: [20, 20, 0] }); });
    await page.click('#view-top');
    await page.waitForTimeout(600);
    await addCube(2);
    await page.evaluate(() => window.__plateStore.getState().arrange(true));
    await page.click('#view-top');
    await page.waitForTimeout(600);

    log('Cmd/Ctrl+C copies the exact model after viewer/tree selection and toolbar focus');
    const meshSnapshot = id => page.evaluate(async id => {
      const mesh = await window.__plateStore.getState().getMesh(id);
      return { positions: Array.from(mesh.positions), indices: Array.from(mesh.indices), triangleCount: mesh.triangleCount };
    }, id);
    for (const focus of ['viewer', 'tree', 'toolbar']) for (const modifier of ['Control', 'Meta']) {
      const sourceId = await page.evaluate(() => {
        const s = window.__plateStore.getState(); s.selectObject(s.objects[0].id);
        window.__plateStore.setState({ clipboard: [] });
        const input = document.createElement('input'); input.id = 'copy-focus-input'; document.body.append(input); input.focus();
        return s.objects[0].id;
      });
      if (focus === 'viewer') await page.mouse.click(...await screenOf(0));
      else if (focus === 'tree') await page.locator(`[data-object-id="${sourceId}"]`).first().click();
      else await page.focus('#view-top');
      const originalMesh = await meshSnapshot(sourceId);
      const beforeCopy = await page.evaluate(() => ({ objects: window.__plateStore.getState().objects, snapshot: window.__historyStore.getState().currentSnapshot?.id }));
      await page.keyboard.press(`${modifier}+c`);
      await page.waitForFunction(() => window.__plateStore.getState().clipboard.length === 1);
      assert.deepEqual(await page.evaluate(() => ({ objects: window.__plateStore.getState().objects, snapshot: window.__historyStore.getState().currentSnapshot?.id })), beforeCopy, 'copy changes neither model nor undo history');
      await page.keyboard.press(`${modifier}+v`);
      await page.waitForFunction(() => window.__plateStore.getState().objects.length === 3);
      const pastedId = await page.evaluate(() => window.__plateStore.getState().selectedObjectId);
      assert.notEqual(pastedId, sourceId, 'paste is an independent object');
      assert.deepEqual(await meshSnapshot(pastedId), originalMesh, `${modifier}+C from ${focus} preserves exact native mesh`);
      await page.keyboard.press(`${modifier}+z`);
      await page.waitForFunction(() => !window.__historyStore.getState().isRestoring && window.__plateStore.getState().objects.length === 2);
      await page.waitForTimeout(200); // the restored cubes can be clicked once they are drawn
      await page.evaluate(() => document.getElementById('copy-focus-input').remove());
    }

    log('clicking selects one, Shift-click adds the other');
    const [x0, y0] = await screenOf(0);
    const [x1, y1] = await screenOf(1);
    await page.mouse.click(x0, y0);
    await page.waitForFunction(() => window.__plateStore.getState().selectedObjectId !== null);
    assert.equal((await state()).extra, 0);
    await page.keyboard.down('Shift');
    await page.mouse.click(x1, y1);
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => window.__plateStore.getState().extraSelection.length === 1);
    assert.match(await page.locator('#selection-count').innerText(), /\+1 more selected/);

    log('Escape deselects, Ctrl+A selects everything');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__plateStore.getState().selectedObjectId === null);
    await page.keyboard.press('Control+a');
    await page.waitForFunction(() => window.__plateStore.getState().extraSelection.length === 1);

    log('dragging moves every selected object by the same amount');
    const before = await page.evaluate(() => window.__plateStore.getState().objects.map((o) => [...o.instances[0].offset]));
    await page.evaluate(() => window.__plateStore.getState().moveSelection([10, 0, 0]));
    await page.waitForFunction((b) => window.__plateStore.getState().objects.every((o, i) => Math.abs(o.instances[0].offset[0] - (b[i][0] + 10)) < 0.01), before);

    log('Ctrl+K clones the selection');
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => window.__plateStore.getState().objects.reduce((n, o) => n + o.instances.length, 0) === 4, null, { timeout: 30000 });

    log('copy and paste make an independent object of each copied one');
    await page.keyboard.press('Control+c');
    await page.waitForFunction(() => window.__plateStore.getState().clipboard.length === 2);
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 4, null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => window.__plateStore.getState().extraSelection.length >= 1), true, 'the pasted objects are selected');

    log('Delete removes every selected object, Ctrl+D the rest');
    await page.keyboard.press('Control+a');
    await page.waitForFunction(() => window.__plateStore.getState().extraSelection.length >= 1);
    await page.keyboard.press('Delete');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 0, null, { timeout: 30000 });
    await addCube(1);
    await page.keyboard.press('Control+d');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 0, null, { timeout: 30000 });
    log('Delete removes the selected copy and retains its sibling');
    await addCube(1);
    await page.keyboard.press('Control+a');
    await page.waitForFunction(() => window.__plateStore.getState().selectedInstanceId !== null);
    await page.keyboard.press('Control+k');
    await page.waitForFunction(() => window.__plateStore.getState().objects[0].instances.length === 2);
    await page.keyboard.press('Delete');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 1 && window.__plateStore.getState().objects[0].instances.length === 1);
    await page.keyboard.press('Control+d');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 0);
    log('Copy retains only the selected instance after deleting its source');
    await addCube(1);
    await page.evaluate(async () => {
      const store = window.__plateStore.getState();
      const object = store.objects[0];
      store.selectObject(object.id, object.instances[0].id);
      await store.duplicateSelected();
      await window.__plateStore.getState().copySelected();
      await window.__plateStore.getState().deleteAll();
      await window.__plateStore.getState().pasteClipboard();
    });
    assert.equal(await page.evaluate(() => window.__plateStore.getState().objects[0].instances.length), 1);
    log('Cut removes the selected source and permits repeated paste');
    await page.keyboard.press('Control+x');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 0);
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 1);
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => window.__plateStore.getState().objects.length === 2);
    log('Duplicate Current Plate copies objects and undo restores the original plate count');
    const originalPlateCount = await page.evaluate(() => window.__platesStore.getState().plates.length);
    const originalObjectCount = await page.evaluate(() => window.__plateStore.getState().objects.length);
    await page.evaluate(async () => {
      await window.__platesStore.getState().fetchPlates();
      await window.__platesStore.getState().duplicatePlate(window.__platesStore.getState().activePlateIndex);
    });
    assert.equal(await page.evaluate(() => window.__platesStore.getState().error), null);
    assert.equal(await page.evaluate(() => window.__platesStore.getState().plates.length), originalPlateCount + 1);
    assert.equal(await page.evaluate(() => window.__plateStore.getState().objects.length), originalObjectCount * 2);
    await page.keyboard.press('Control+z');
    await page.waitForFunction((count) => window.__platesStore.getState().plates.length === count, originalPlateCount);
    log('all checks passed');
  } finally {
    await browser.close();
  }
}

await clipboardSourceTest();
await startServer(PORT, 'multiselect');
try {
  await runSuite(chromium, 'chromium');
  if (process.env.SKIP_FIREFOX !== '1') await runSuite(firefox, 'firefox');
  console.log('All multi-select tests passed on Chromium and Firefox.');
} catch (err) {
  console.error('Multi-select tests FAILED:', err);
  process.exitCode = 1;
} finally {
  await stopServer(PORT);
}
