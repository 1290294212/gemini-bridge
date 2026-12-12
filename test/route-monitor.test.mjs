import test from 'node:test';
import assert from 'node:assert/strict';
import {routeMonitor} from '../src/route-monitor.mjs';

const bad={reason:'HTTP 502',attempts:2}, good={reason:null,attempts:1};

test('model failures do not override explicit pause, timeout or route shutdown',()=>{
  let now=0;
  const m=routeMonitor(()=>now);
  m.start();m.beginRead('loadCodeAssist')(bad);
  assert.equal(m.status(),'model_error');
  now=31000;
  m.beginRead('loadCodeAssist')(good);
  assert.equal(m.status(),'paused');
  m.start();m.beginRead('loadCodeAssist')(bad);
  m.fail();assert.equal(m.status(),'failed');
  assert.equal(m.modelIssue().reason,'HTTP 502');
  m.stop();assert.equal(m.modelIssue(),null);
  assert.equal(m.status(),'off');
});

test('an abandoned newer fetch cannot hide a successful refresh; a completed newer result wins',()=>{
  const m=routeMonitor(()=>100);
  m.start();m.beginRead('fetchAvailableModels')(bad);
  const a=m.beginRead('fetchAvailableModels');
  m.beginRead('fetchAvailableModels');
  a(good);
  assert.equal(m.modelIssue(),null);
  const older=m.beginRead('fetchAvailableModels');
  m.beginRead('fetchAvailableModels')(bad);
  older(good);assert.equal(m.status(),'model_error');
  const prior=m.beginRead('loadCodeAssist');
  m.beginRead('fetchAvailableModels')(good);
  prior(bad);
  assert.equal(m.status(),'observed');
});

test('model list failure is not cleared by an old or unrelated host response',()=>{
  const m=routeMonitor(()=>100);
  m.start();
  const older=m.beginRead('fetchAvailableModels');
  m.beginRead('loadCodeAssist')(bad);
  older(good);
  assert.equal(m.status(),'model_error');
  m.start();m.beginRead('fetchAvailableModels')(good);
  assert.equal(m.status(),'observed');
  m.beginRead('fetchAvailableModels')(bad);
  m.beginRead('loadCodeAssist')(good);
  assert.equal(m.status(),'model_error');
  assert.equal(m.catalogReady(),false);
});
