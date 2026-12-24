import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from '../../app/node_modules/esbuild/lib/main.js';
import { chromium } from 'playwright';

const resolveDir = new URL('../../app/', import.meta.url).pathname;
const fixture = `import React from 'react'; import {create} from 'zustand';
    export const useAppStore=create(()=>({sliceResult:{gcode:new Uint8Array([1])},currentConfig:{},
      selectedPrinter:'Fixture',selectedVendor:'Fixture',userPresets:[],isEngineReady:true,isSlicing:false}));
    export const usePrefsStore=create(()=>({display:{previewLowQuality:false,previewLighting:true,previewShowFps:false},setDisplayPref(){}}));
    export const useTranslation=()=>({t:key=>key}); export const translate=key=>key;
    export const resolveBedAssets=async()=>({}); export const displayBedOutline=points=>points;
    export const loadBedModelOutline=async()=>[];
    let nativeLayers=0, loadedBytes=null; export const getLayersCount=()=>nativeLayers;
    export const getPreviewModule=async()=>({});
    export const heavy={value:false}; export const inits={value:0};
    export const clearGcode=()=>{nativeLayers=0;loadedBytes=null;const released=heavy.value;heavy.value=false;return released};
    export const initPreview=async()=>{inits.value++;clearGcode()}; export const disposePreview=clearGcode;
    export const getPreviewInstance=()=>({});
    export const cameraCalls=[]; export const setCameraMoving=value=>cameraCalls.push(value);
    export const cancelPendingGcodeLoad=()=>{}; export const dropRetainedPrepared=()=>{};
    export const pendingLoads=[];
    export const getLoadedValue=()=>loadedBytes?.[0];
    export const loadGcode=bytes=>{
      const finish=()=>{loadedBytes=bytes;nativeLayers=12;return {layers:12,timeS:125,features:[]}};
      if (bytes[0]<3) return finish();
      return new Promise((resolve,reject)=>pendingLoads.push({
        finish:()=>resolve(finish()),
        // emptied: the viewer had started taking the new data and is left with nothing.
        fail:(message,name='Error',emptied=false)=>{if(emptied){loadedBytes=null;nativeLayers=0}reject(Object.assign(new Error(message),{name}))}
      }));
    };
    export const getLayersZs=()=>Array.from({length:12},(_,i)=>(i+1)*.2);
    export const getMoveRange=()=>({min:0,max:100});
    export const getLegendData=()=>({viewType:'FeatureType',title:'Line Type',type:'features',items:[],options:[]});
    export const isGcodeLoaded=bytes=>loadedBytes===bytes; export const isViewerEmpty=()=>loadedBytes===null;
    export const setLowQuality=()=>{}; export const setViewType=()=>{};
    export const setLightingEnabled=()=>{};
    export const performanceListeners=new Set();
    export const subscribePerformance=listener=>{performanceListeners.add(listener);return()=>performanceListeners.delete(listener)};
    let performanceSample={idle:true,fps:null,cpuMs:null};export const getPerformanceSnapshot=()=>performanceSample;
    export const publishPerformance=sample=>{performanceSample=sample;performanceListeners.forEach(listener=>listener(sample))};
    export const resize=()=>{}; export const requestRender=()=>{};
    export const zoom=()=>{}; export const pan=()=>{}; export const orbit=()=>{};
    export const resetCamera=()=>{}; export const setBedPolygon=()=>{};
    export const setLayerRange=()=>{}; export const setMove=()=>{};
    export const toggleExtrusionRole=()=>{}; export const toggleOption=()=>{};
    export const LayerSlider=()=>null; export const MoveSlider=()=>null;
    export const ViewTypeLegend=()=>null; export const SliceStatsPanel=()=>null;
    export const CustomGcodeDialog=()=>null; export const PlateSelectorBar=()=>null;
    export const GCodeWindow=()=>null;`;

// The native preview module and the parse worker, for the view over the real viewer wrapper. A file is
// told apart by its first byte; 200 makes a packet above the size the module stays warm for.
const nativeFixture = `window.native={loaded:null,gate:null,modules:0};
    export default async function createOrcaPreview(){
      native.modules++; await native.gate;
      const files=new Map();
      return {FS:{mkdirTree(){},writeFile:(path,bytes)=>files.set(path,bytes),unlink:path=>files.delete(path),readFile:path=>files.get(path)},
        PThread:{terminateRuntime(){}},
        OrcaPreview:class{
          loaded=null;
          init(){native.loaded=null;return true} resize(){} delete(){} clearGcode(){} render(){} resetCamera(){} zoom(){}
          setLightingEnabled(){} setLowQuality(){} setLightTheme(){} setBedPolygon(){} setToolColors(){} setViewType(){}
          loadParsedGcode(path){this.loaded=native.loaded=files.get(path)[0];return JSON.stringify({layers:12,moves:100,timeS:125,features:[]})}
          getLayersZs(){return JSON.stringify(this.loaded===null?[]:Array.from({length:12},(_,i)=>(i+1)*.2))}
          getMoveRange(){return JSON.stringify({min:0,max:this.loaded===null?0:100})}
          getLegendData(){return JSON.stringify({viewType:'FeatureType',title:'Line Type',type:'features',options:[],items:this.loaded===null?[]:[{id:this.loaded}]})}
          getLayersCount(){return this.loaded===null?0:12} getMovesCount(){return this.loaded===null?0:100}
        }};
    }`;
const workerClient = `export const preparePreview=async bytes=>{
      const packet=new Uint8Array(bytes[0]===200?65*1024*1024:1);packet[0]=bytes[0];
      return {packet,stats:{layers:12,moves:100,timeS:125,features:[]}};
    };
    export const cancelPreviewWorker=()=>{};`;

/** PreviewView over the stubbed viewer wrapper, or, with `real`, over the real one. */
const bundleView = async (real) => (await build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';
      import{PreviewView}from'./src/preview/PreviewView';
      import{usePreviewStore,cancelPendingPreviewLoad}from'./src/preview/previewStore';import*as fixture from'fixture';
      window.fixture={...fixture,usePreviewStore,cancelPendingPreviewLoad};window.root=createRoot(document.getElementById('root'));
      window.loadPreview=value=>fixture.useAppStore.setState({sliceResult:{gcode:new Uint8Array([value])}});
      window.renderPreview=(active=true)=>window.root.render(<PreviewView active={active}/>);window.renderPreview();`,loader:'tsx',resolveDir},
    bundle:true,write:false,format:'iife',loader:{'.css':'empty'},plugins:[{name:'native-boundary',setup(b){
      b.onResolve({filter:/^fixture$|\/(appStore|prefsStore|i18n|bedAssets|bedModelOutline|orcaPreviewModule|LayerSlider|MoveSlider|ViewTypeLegend|SliceStatsPanel|CustomGcodeDialog|PlateSelectorBar|GCodeWindow)$/},
        args=>real&&args.path.endsWith('/orcaPreviewModule')?undefined:{path:'fixture',namespace:'fixture'});
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:fixture,resolveDir}));
      b.onResolve({filter:/\/MobilePreview$/},()=>({path:'mobile',namespace:'mobile'}));
      b.onLoad({filter:/.*/,namespace:'mobile'},()=>({contents:`import React from'react';export const MobilePreview=({canvas})=>React.createElement('div',null,canvas);`,resolveDir}));
      if (!real) return;
      b.onLoad({filter:/\/orcaPreviewModule\.ts$/},async args=>({loader:'ts',
        contents:(await readFile(args.path,'utf8')).replaceAll('import(/* @vite-ignore */ runtimeUrl)',"import('native-module')")}));
      b.onResolve({filter:/^native-module$/},()=>({path:'module',namespace:'native'}));
      b.onResolve({filter:/\/previewWorkerClient$/},()=>({path:'worker',namespace:'native'}));
      b.onLoad({filter:/.*/,namespace:'native'},args=>({contents:args.path==='module'?nativeFixture:workerClient,resolveDir}));
    }}]})).outputFiles[0].text;

let browser, script, realScript;
before(async () => {
  [script, realScript] = await Promise.all([bundleView(false), bundleView(true)]);
  browser = await chromium.launch({headless:true});
});
after(() => browser?.close());

/** A desktop-sized PreviewView showing its first slice. */
const mount = async () => {
  const page = await browser.newPage({viewport:{width:900,height:844}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.setContent('<div id="root" style="height:700px"></div>');
  await page.addScriptTag({content:script});
  await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().layersCount===12);
  return {page, errors};
};
/** What a restored WebGL context does: the viewer is created again on the same canvas. */
const replaceViewer = async page => {
  const inits = await page.evaluate(()=>window.fixture.inits.value);
  await page.evaluate(()=>document.getElementById('canvas').dispatchEvent(new Event('webglcontextrestored')));
  await page.waitForFunction(count=>window.fixture.inits.value>count&&window.fixture.usePreviewStore.getState().isInitialized, inits);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
};
const switchToMobile = async page => {
  await page.setViewportSize({width:390,height:844});
  await page.locator('.mobile-preview').waitFor();
  await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().isInitialized);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
};
/** The G-code import path: a load that the app's slice result knows nothing about yet. */
const startImport = (page, value) => page.evaluate(value=>{
  window.imported=new Uint8Array([value]);
  window.importing=window.fixture.usePreviewStore.getState().loadGcodeBytes(window.imported)
    .then(()=>'loaded',error=>error.name);
}, value);
const pendingLoads = page => page.evaluate(()=>window.fixture.pendingLoads.length);
const loadedValue = page => page.evaluate(()=>window.fixture.getLoadedValue());

test('an import survives the viewer being replaced while it is parsed', async () => {
  const {page, errors} = await mount();
  await startImport(page, 9);
  await replaceViewer(page);
  await switchToMobile(page);
  assert.equal(await pendingLoads(page), 1, 'the import was not parsed again');
  await page.evaluate(()=>window.fixture.pendingLoads[0].finish());
  assert.equal(await page.evaluate(()=>window.importing), 'loaded');
  await page.evaluate(()=>window.fixture.useAppStore.setState({sliceResult:{gcode:window.imported}}));
  await page.waitForFunction(()=>window.fixture.getLoadedValue()===9&&window.fixture.usePreviewStore.getState().layersCount===12);
  assert.deepEqual(errors,[]);
  await page.close();
});

test('a replaced viewer waits for the import, and shows the previous slice if it fails', async () => {
  const {page} = await mount();
  await startImport(page, 9);
  await replaceViewer(page);
  assert.equal(await loadedValue(page), undefined, 'the previous slice is not loaded over the import');
  await page.evaluate(()=>window.fixture.pendingLoads[0].fail('bad file'));
  assert.equal(await page.evaluate(()=>window.importing), 'Error');
  await page.waitForFunction(()=>window.fixture.getLoadedValue()===1&&window.fixture.usePreviewStore.getState().layersCount===12);
  await page.close();
});

test('a load that is cancelled leaves the viewer to load the file that is open', async () => {
  const {page} = await mount();
  const shown = value => page.waitForFunction(value=>window.fixture.getLoadedValue()===value&&
    window.fixture.usePreviewStore.getState().layersCount===12, value, {timeout:3000});
  // The viewer was replaced during an import and waits for it; then the import is cancelled and nothing follows.
  await startImport(page, 9);
  await replaceViewer(page);
  await page.evaluate(()=>window.fixture.cancelPendingPreviewLoad());
  await shown(1);
  // The open file's own load is cancelled the same way.
  await page.evaluate(()=>window.loadPreview(5));
  await page.waitForFunction(()=>window.fixture.pendingLoads.length===2);
  await page.evaluate(()=>window.fixture.cancelPendingPreviewLoad());
  await page.waitForFunction(()=>window.fixture.pendingLoads.length===3, null, {timeout:3000});
  await page.evaluate(()=>window.fixture.pendingLoads.at(-1).finish());
  await shown(5);
  assert.equal(await page.locator('#preview-loading-overlay').count(), 0);
  await page.close();
});

test('a second small file opened while the module is replaced is the one shown', async () => {
  const page = await browser.newPage({viewport:{width:900,height:844}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.setContent('<div id="root" style="height:700px"></div>');
  await page.addScriptTag({content:realScript});
  const shown = value => page.waitForFunction(value=>window.native.loaded===value&&
    window.fixture.usePreviewStore.getState().layersZs.length===12, value, {timeout:3000});
  await shown(1);
  await page.evaluate(()=>window.loadPreview(200));
  await shown(200);
  // The next module takes its time, as a download does.
  await page.evaluate(()=>{window.native.gate=new Promise(resolve=>window.openGate=resolve);window.loadPreview(2)});
  await page.waitForFunction(()=>window.native.modules===2);
  await page.evaluate(()=>window.loadPreview(3));
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.evaluate(()=>window.openGate());
  await shown(3);
  const store = await page.evaluate(()=>{const s=window.fixture.usePreviewStore.getState();
    return {initialized:s.isInitialized, loading:s.isLoading, layers:s.layersCount, maxMove:s.maxMove, legend:s.legend.items};});
  assert.deepEqual(store, {initialized:true, loading:false, layers:12, maxMove:100, legend:[{id:3}]});
  assert.equal(await page.locator('#preview-loading-overlay').count(), 0);
  assert.deepEqual(errors,[]);
  await page.close();
});

test('the lost-context notice goes away with the canvas that lost it', async () => {
  const {page} = await mount();
  await page.evaluate(()=>document.getElementById('canvas').dispatchEvent(new Event('webglcontextlost',{cancelable:true})));
  await page.getByRole('alert').waitFor();
  await switchToMobile(page);
  assert.equal(await page.getByRole('alert').count(), 0);
  await page.close();
});

test('hiding Preview, hiding the document or losing the context ends a camera move', async () => {
  const {page} = await mount();
  await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().isInitialized);
  await page.evaluate(()=>{
    const canvas=document.getElementById('canvas');
    canvas.setPointerCapture=canvas.releasePointerCapture=()=>{};
    const pointer=(type,x)=>canvas.dispatchEvent(new PointerEvent(type,{pointerId:1,pointerType:'mouse',button:0,clientX:x,clientY:10}));
    window.drag=()=>{window.fixture.cameraCalls.length=0;pointer('pointerdown',10);pointer('pointermove',30);return window.fixture.cameraCalls.at(-1)};
    window.moveOn=()=>{window.fixture.cameraCalls.length=0;pointer('pointermove',60);return window.fixture.cameraCalls.length};
  });
  const interruptions = [
    ['Preview hidden', ()=>page.evaluate(()=>window.renderPreview(false)), ()=>page.evaluate(()=>window.renderPreview(true))],
    ['document hidden', ()=>page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))}),
      ()=>page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))})],
    ['context lost', ()=>page.evaluate(()=>document.getElementById('canvas').dispatchEvent(new Event('webglcontextlost',{cancelable:true}))), async()=>{}],
  ];
  for (const [name, interrupt, resume] of interruptions) {
    assert.equal(await page.evaluate(()=>window.drag()), true, name);
    await interrupt();
    await page.waitForFunction(()=>window.fixture.cameraCalls.at(-1)===false, null, {timeout:2000}).catch(()=>assert.fail(`${name}: the move did not end`));
    assert.equal(await page.evaluate(()=>window.moveOn()), 0, `${name}: the interrupted drag stays ended`);
    await resume();
  }
  await page.close();
});

test('the C key toggles the G-code window only in a visible Preview without a dialog', async () => {
  const {page} = await mount();
  const press = () => page.evaluate(async()=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'c'}));
    return window.fixture.usePreviewStore.getState().showGcodeWindow;
  });
  assert.equal(await press(), true);
  assert.equal(await press(), false);
  await page.evaluate(()=>window.renderPreview(false));
  assert.equal(await press(), false, 'Preview is hidden');
  await page.evaluate(()=>{window.renderPreview(true);document.body.insertAdjacentHTML('beforeend','<div role="dialog">Open</div>')});
  assert.equal(await press(), false, 'a dialog is open');
  await page.close();
});

test('lifting one finger of a pinch keeps the camera moving', async () => {
  const {page} = await mount();
  await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().isInitialized);
  const moves = await page.evaluate(()=>{
    const canvas=document.getElementById('canvas'), held=new Set();
    // As a browser does: letting go of a held pointer tells the element that it lost it.
    canvas.setPointerCapture=id=>held.add(id); canvas.hasPointerCapture=id=>held.has(id);
    canvas.releasePointerCapture=id=>{held.delete(id);canvas.dispatchEvent(new PointerEvent('lostpointercapture',{pointerId:id,pointerType:'touch'}))};
    const finger=(type,id,x)=>canvas.dispatchEvent(new PointerEvent(type,{pointerId:id,pointerType:'touch',clientX:x,clientY:10,bubbles:true}));
    window.fixture.cameraCalls.length=0;
    finger('pointerdown',1,10); finger('pointerdown',2,90); finger('pointermove',2,120);
    finger('pointerup',2,120); finger('pointermove',1,40);
    const during=[...window.fixture.cameraCalls];
    finger('pointerup',1,40);
    return {during, after:window.fixture.cameraCalls.at(-1)};
  });
  assert.deepEqual(moves.during, [true, true], 'lighting stays off while a finger moves');
  assert.equal(moves.after, false);
  await page.close();
});

test('a load that leaves the viewer empty brings back the file still open, or clears its numbers', async () => {
  const {page} = await mount();
  await page.evaluate(()=>window.loadPreview(5));
  await page.waitForFunction(()=>window.fixture.pendingLoads.length===1);
  await page.evaluate(()=>window.fixture.pendingLoads[0].finish());
  await page.waitForFunction(()=>window.fixture.getLoadedValue()===5);
  const importAndEmpty = async value => {
    await startImport(page, value);
    await page.evaluate(()=>window.fixture.pendingLoads.at(-1).fail('out of memory','Error',true));
  };
  // Twice: a file that came back can be brought back again.
  for (const reload of [3, 5]) {
    await importAndEmpty(9);
    await page.waitForFunction(count=>window.fixture.pendingLoads.length===count, reload);
    await page.evaluate(()=>window.fixture.pendingLoads.at(-1).finish());
    await page.waitForFunction(()=>window.fixture.getLoadedValue()===5&&window.fixture.usePreviewStore.getState().layersCount===12);
  }
  await importAndEmpty(9);
  await page.waitForFunction(()=>window.fixture.pendingLoads.length===7);
  await page.evaluate(()=>window.fixture.pendingLoads.at(-1).fail('out of memory','Error',true));
  await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().stats===null&&window.fixture.usePreviewStore.getState().layersCount===0);
  assert.equal(await page.evaluate(()=>window.fixture.pendingLoads.length), 7, 'no further tries');
  await page.close();
});

test('the lost-context notice fits a small viewport with large text', async () => {
  const {page} = await mount();
  for (const sheet of ['src/index.css', 'src/design/tokens.css', 'src/design/components.css', 'src/preview/PreviewPerformance.css'])
    await page.addStyleTag({content: await readFile(new URL(sheet, `file://${resolveDir}`), 'utf8')});
  // A short landscape phone with larger text.
  await page.addStyleTag({content: '#root{position:relative;height:150px!important;overflow:hidden}.preview-context-lost{font-size:24px}'});
  await page.evaluate(()=>document.getElementById('canvas').dispatchEvent(new Event('webglcontextlost',{cancelable:true})));
  await page.getByRole('alert').waitFor();
  await page.evaluate(()=>{document.querySelector('.preview-context-lost span').textContent=
    'Die 3D-Vorschau hat ihren Grafikkontext verloren. Laden Sie die Seite neu, falls er nicht zurückkehrt.'});
  const box = await page.evaluate(()=>{
    const view=document.getElementById('root').getBoundingClientRect(), notice=document.querySelector('.preview-context-lost').getBoundingClientRect();
    return {above:notice.top-view.top, below:view.bottom-notice.bottom};
  });
  assert.ok(box.above>=0&&box.below>=0, JSON.stringify(box));
  await page.getByRole('button', {name:'Reload'}).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(()=>{
    const {x,y,width,height}=document.querySelector('.preview-context-lost button').getBoundingClientRect();
    return document.elementFromPoint(x+width/2,y+height/2)?.textContent;
  }), 'Reload');
  await page.close();
});

test('PreviewView resets disposed metadata and tracks the current G-code load', async () => {
    const {page, errors} = await mount();
    await page.evaluate(()=>window.fixture.usePrefsStore.setState(state=>({display:{...state.display,previewShowFps:true}})));
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===1);
    await page.evaluate(()=>window.fixture.publishPerformance({idle:false,fps:48,cpuMs:1.25}));
    await page.waitForFunction(()=>document.querySelector('.preview-performance')?.textContent==='48 FPSCPU 1.3 ms');
    await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))});
    assert.equal(await page.evaluate(()=>window.fixture.performanceListeners.size),0,'hidden document detaches measurement');
    await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))});
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===1);
    await page.evaluate(()=>window.renderPreview(false));
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===0);
    assert.equal(await page.locator('.preview-performance').count(),0,'inactive Preview removes the overlay');
    await page.evaluate(()=>window.renderPreview());
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===1);
    await page.evaluate(()=>window.fixture.useAppStore.setState({sliceResult:null}));
    await page.setViewportSize({width:390,height:844});
    await page.locator('.mobile-preview').waitFor();
    await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().isInitialized);
    assert.equal(await page.evaluate(()=>window.fixture.getLayersCount()),0);
    assert.equal(await page.evaluate(()=>window.fixture.usePreviewStore.getState().layersCount),0,
      'disposed toolpaths must not leave loaded controls attached to an empty native viewer');
    assert.equal(await page.evaluate(()=>window.fixture.usePreviewStore.getState().stats),null);
    await page.evaluate(()=>window.fixture.useAppStore.setState({sliceResult:{gcode:new Uint8Array([2])}}));
    await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().layersCount===12);
    await page.setViewportSize({width:900,height:844});
    await page.locator('#orca-preview-view:not(.mobile-preview)').waitFor();
    await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().isInitialized&&window.fixture.getLayersCount()===12);
    assert.equal(await page.evaluate(()=>window.fixture.usePreviewStore.getState().layersCount),12);
    await page.evaluate(()=>window.fixture.usePrefsStore.setState(state=>({display:{...state.display,previewShowFps:false}})));
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===0);
    await page.evaluate(()=>window.fixture.usePrefsStore.setState(state=>({display:{...state.display,previewShowFps:true}})));
    await page.waitForFunction(()=>window.fixture.performanceListeners.size===1);
    await page.waitForFunction(()=>document.querySelector('canvas[data-preview-ready]'));
    await page.evaluate(()=>window.loadPreview(3));
    await page.waitForFunction(()=>window.fixture.pendingLoads.length===1);
    const previousFrame = await page.evaluate(()=>window._previewFirstFrameTime);
    await page.evaluate(()=>window.loadPreview(4));
    await page.waitForFunction(()=>window.fixture.pendingLoads.length===2);
    await page.evaluate(()=>window.fixture.pendingLoads[1].finish());
    await page.waitForFunction(previous=>window._previewFirstFrameTime>previous, previousFrame);
    const rejectPreparation = (index, message, name) => page.evaluate(async ({ index, message, name }) => {
      window.fixture.pendingLoads[index].fail(message, name);
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    }, { index, message, name });
    const overlay = () => page.evaluate(()=>document.querySelector('#preview-error-overlay')?.textContent ?? null);
    await rejectPreparation(0, 'Preview preparation canceled', 'AbortError');
    assert.equal(await overlay(), null, 'a canceled preparation must not overlay the winning preview');
    assert.equal(await page.evaluate(()=>window.fixture.getLoadedValue()), 4);

    await page.evaluate(()=>window.loadPreview(5));
    await page.waitForFunction(()=>window.fixture.pendingLoads.length===3);
    const winningFrame = await page.evaluate(()=>window._previewFirstFrameTime);
    assert.equal(await page.locator('#preview-loading-overlay').count(), 1, 'desktop shows loading overlay during in-flight load');
    await page.evaluate(()=>window.renderPreview(false));
    await page.evaluate(()=>window.renderPreview(true));
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(()=>window.fixture.pendingLoads.length), 3,
      'desktop active toggles must not restart an in-flight G-code load');
    await page.evaluate(()=>window.loadPreview(6));
    await page.waitForFunction(()=>window.fixture.pendingLoads.length===4);
    await rejectPreparation(2, 'obsolete parser failure');
    assert.equal(await overlay(), null, 'a superseded failure must not write an error');
    assert.equal(await page.evaluate(()=>window.fixture.usePreviewStore.getState().isLoading), true);
    assert.equal(await page.evaluate(()=>window._previewFirstFrameTime), winningFrame,
      'old toolpaths must not mark the pending G-code as frame ready');

    await rejectPreparation(3, 'Preview preparation canceled', 'AbortError');
    assert.equal(await overlay(), null, 'canceling the current load leaves the previous preview visible');
    assert.equal(await page.evaluate(()=>window.fixture.usePreviewStore.getState().isLoading), false);
    assert.equal(await page.evaluate(()=>window.fixture.getLoadedValue()), 4);

    await page.evaluate(()=>window.fixture.usePreviewStore.getState().resetGcodeAction());
    await page.evaluate(()=>window.fixture.useAppStore.setState({isSlicing:true,sliceResult:null}));
    assert.equal(await page.locator('#preview-empty-prompt').count(), 0, 'empty prompt stays hidden while slicing');
    await page.evaluate(()=>{window.fixture.useAppStore.setState({isSlicing:false});window.loadPreview(7);});
    await page.waitForFunction(()=>window.fixture.pendingLoads.length===5);
    assert.equal(await page.locator('#preview-loading-overlay').count(), 1, 'desktop shows loading overlay when loading after clear');
    assert.equal(await page.locator('#preview-empty-prompt').count(), 0, 'empty prompt stays hidden while G-code is loading');
    await rejectPreparation(4, 'current parser failure');
    assert.match(await overlay(), /Preview Initialization Error.*current parser failure/);
    assert.equal(await page.locator('#preview-loading-overlay').count(), 0, 'loading overlay hides after load error');

    // A lost WebGL context offers a reload, and a restored one gets a new viewer with the toolpaths.
    await page.evaluate(()=>window.loadPreview(1));
    await page.waitForFunction(()=>window.fixture.usePreviewStore.getState().layersCount===12);
    const inits = await page.evaluate(()=>window.fixture.inits.value);
    assert.equal(await page.evaluate(()=>{const lost=new Event('webglcontextlost',{cancelable:true});
      document.getElementById('canvas').dispatchEvent(lost);return lost.defaultPrevented;}), true, 'the context can be restored');
    await page.getByRole('alert').getByRole('button',{name:'Reload'}).waitFor();
    await page.evaluate(()=>document.getElementById('canvas').dispatchEvent(new Event('webglcontextrestored')));
    await page.waitForFunction(count=>window.fixture.inits.value===count+1&&window.fixture.getLayersCount()===12, inits);
    assert.equal(await page.getByRole('alert').count(), 0);

    // Clearing a large result releases the native module, so the viewer is created again.
    await page.evaluate(()=>{window.fixture.heavy.value=true;window.fixture.usePreviewStore.getState().resetGcodeAction();});
    await page.waitForFunction(count=>window.fixture.inits.value===count+2&&window.fixture.usePreviewStore.getState().isInitialized, inits);

    const gesture = await page.evaluate(async()=>{
      const canvas=document.getElementById('canvas'), calls=window.fixture.cameraCalls;
      canvas.setPointerCapture=canvas.releasePointerCapture=()=>{};
      const pointer=(type,x)=>canvas.dispatchEvent(new PointerEvent(type,{pointerId:1,pointerType:'mouse',button:0,clientX:x,clientY:10}));
      const wheel=()=>canvas.dispatchEvent(new WheelEvent('wheel',{deltaY:100,cancelable:true}));
      calls.length=0; pointer('pointerdown',10); pointer('pointerup',10);
      const click=calls.includes(true);
      calls.length=0; pointer('pointerdown',10); pointer('pointermove',30); pointer('pointermove',50);
      const dragging=[...calls]; pointer('pointerup',50); const released=calls.at(-1);
      calls.length=0; wheel(); const notch=[...calls]; wheel(); const zooming=[...calls];
      await new Promise(resolve=>setTimeout(resolve,400));
      return {click,dragging,released,notch,zooming,rest:calls.at(-1)};
    });
    assert.deepEqual(gesture,{click:false,dragging:[true,true],released:false,notch:[],zooming:[true],rest:false});

    await page.evaluate(()=>window.root.unmount());
    assert.equal(await page.evaluate(()=>window.fixture.performanceListeners.size),0,'unmount removes the observer');
    assert.deepEqual(errors,[]);
    await page.close();
});
