import test from 'node:test';
import assert from 'node:assert/strict';
import {createStreamRedactor,redactText} from './stream-redaction.mjs';

const secret='FAKE_SENTINEL_123456789';
// Synthetic PEM boundaries for split-point tests, not actual key material.
const boundary=(edge,kind='')=>`-----${edge} ${kind}PRIVATE KEY-----`;
const fakePem=(kind='')=>`${boundary('BEGIN',kind)}\n${secret}\n${boundary('END',kind)}`;
const cases=[
  `password=${secret}`,`Bearer ${secret}`,`authorization: Bearer ${secret}`,`Authorization: Basic ${secret}`,
  `"api_key": "${secret} trailing secret"`, `API-KEY = '${secret} with spaces'`, `accessToken=${secret}`,
  `secret="a\\" ${secret}"`,`token=${secret}`,`sk-${secret}`,`ghp_${secret}`,`github_pat_${secret}`,`sk${secret}`,`ghp${secret}`,
  `Bearer sk-${secret}`,fakePem('RSA '),`password=${fakePem()}`,fakePem('OPENSSH '),
  `task${fakePem()}`,`sk-abc${fakePem()}`,
];
for (const [index,input] of cases.entries()) test(`recognized credential ${index+1}: all split points, single-character updates and double filtering`,()=>{
  const text=`public ${input} suffix`;
  const expected=redactText(text);
  assert.ok(expected.startsWith('public ')&&expected.endsWith(' suffix'));
  assert.ok(expected.includes('[REDACTED]'));assert.ok(!expected.includes(secret));
  assert.equal(redactText(expected),expected);
  const check=chunks=>{
    const stream=createStreamRedactor();
    const events=chunks.map(chunk=>stream.push(chunk));events.push(stream.finish());
    assert.equal(events.join(''),expected);
    assert.equal(events.map(redactText).join(''),expected);
    assert.equal(stream.finish(),'');
  };
  for(let i=0;i<text.length;i++)check([text.slice(0,i),'',text.slice(i)]);
  check([...text]);
});

test('unclosed values are masked and long secret bodies do not block later public text',()=>{
  for(const begin of [boundary('BEGIN')+'\n','password="','Bearer ','sk-']){
    const stream=createStreamRedactor();assert.ok(!stream.push(begin+secret).includes(secret));
    for(let i=0;i<256;i++)assert.equal(stream.push('a'.repeat(16384)),'');
    assert.equal(stream.finish(),'');
  }
  const stream=createStreamRedactor();assert.equal(stream.push(boundary('BEGIN')),'[REDACTED]');
  assert.equal(stream.push('x'.repeat(4000000)),'');assert.equal(stream.push('-----END PRIVATE KEY----- normal'),' normal');
});
test('ordinary chunks stream immediately without reshaping a large burst',()=>{
  const stream=createStreamRedactor();
  for(const s of ['Hello',' world','Public answer','中文内容','x'.repeat(1_000_000),' task-description ','模板 task-name','英语。'])assert.equal(stream.push(s),s);
  for(let n=0;n<17000;n++)assert.equal(stream.push(`${n},`),`${n},`);
  assert.equal(stream.finish(),'');
  assert.throws(()=>stream.push('late'),TypeError);assert.throws(()=>createStreamRedactor().push({}),TypeError);
  assert.equal(redactText(null),undefined);
});
test('separate streams do not share pending secrets or private key state',()=>{
  const a=createStreamRedactor(),b=createStreamRedactor();
  assert.equal(a.push('password='),'password=');assert.equal(b.push('visible'),'visible');
  assert.equal(a.push(secret),'[REDACTED]');assert.equal(a.finish(),'');assert.equal(b.finish(),'');
});
