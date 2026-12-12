import test from 'node:test';
import assert from 'node:assert/strict';
import {sectionIndex,sectionDelta} from '../src/system-sections.mjs';

const wrap = text => ({role:'user',parts:[{text}]});
const make = (info, skills='Alpha') => '<identity>\nBridge\n</identity>\n<skills>\n'+skills+'\n</skills>\n<user_information>\n'+info+'\n</user_information>';
test('only whole changed blocks are replaced; skills can change or remain local on delta',()=>{
  const index=sectionIndex(wrap(make('old')));
  assert.deepEqual(sectionDelta(index,wrap(make('new'))),{user_information:'<user_information>\nnew\n</user_information>'});
  assert.deepEqual(sectionDelta(index,wrap(make('old','Beta'))),{skills:'<skills>\nBeta\n</skills>'});
  assert.equal(sectionDelta(index,wrap(make('old'))),null);
});
test('malformed, novel or reordered sections, extra parts and role changes fail closed',()=>{
  const input=make('original'),index=sectionIndex(wrap(input));
  for(const text of [input+'\n<unknown>\nx\n</unknown>',input+'\n<skills>\nx\n</skills>',input+'\nnew rule',
    input.replace('</skills>','</identity>'),input.replace('Alpha','<subagents>\nnested\n</subagents>'),
    input.replace('Bridge','changed'),input.replace('\n<skills>','\n\n<skills>'),input.replace(/<skills>[\s\S]*?<\/skills>/,''),
    input.replace(/(<skills>[\s\S]*?<\/skills>)\n(<user_information>[\s\S]*)/,'$2\n$1')]){
    assert.equal(sectionDelta(index,wrap(text)),null);
  }
  for(const value of [{...wrap(make('new')),role:'system'},{...wrap(input),other:true},{parts:[{text:input},{text:'new'}],role:'user'}])
    assert.equal(sectionDelta(index,value),null);
});

test('a failed model switch does not transfer section baselines to the next model',async()=>{
  const {ContinuationStore}=await import('../src/continuation.mjs');
  const store=new ContinuationStore();
  const msg=text=>({role:'user',parts:[{text}]});
  const first=msg('start'),answer={role:'model',parts:[{text:'OK'}]};
  const scope={accountId:'a',conversationId:'cid',thinking:1,sectionUpdates:true};
  const initial=store.begin({...scope,model:'a',hostContext:{systemInstruction:wrap(make('old')),contents:[first]}});
  store.commit(initial,{handle:{conversationId:'remote',bytes:Buffer.from('x')},assistant:answer});
  const next={...scope,model:'b',hostContext:{systemInstruction:wrap(make('new')),contents:[first,answer,msg('continue')]}};
  const pending=store.begin(next);
  assert.ok(!pending.systemSections);
  store.abort(pending);
  store.allowRetry(scope);
  assert.ok(!store.begin(next).systemSections);
});
