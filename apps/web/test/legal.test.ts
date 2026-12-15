import {test} from 'node:test';import assert from 'node:assert/strict';
import {publishedNotice,validateNotice,PUBLISHED_NOTICES,type LegalNotice} from '../lib/legal';
const good:LegalNotice={title:'Privacy policy',version:'2027-01-15',effective:'2027-01-15',sections:[{heading:'Who we are',paragraphs:['Acloud is operated by a generated company.']}]};
test('unpublished notices render the holding state',()=>{assert.equal(publishedNotice('privacy',{privacy:null,terms:null}),null);});
test('an approved notice is returned',()=>{assert.equal(publishedNotice('terms',{privacy:null,terms:good}),good);});
for(const text of ['[LEGAL PERSON OR COMPANY — TO BE CONFIRMED]','[CONFIRM PROVIDER LOCATIONS]','[INSERT APPROVED RETENTION PERIODS]','[TBD]'])
 test('draft placeholder is refused: '+text,()=>assert.throws(()=>validateNotice({...good,sections:[{heading:'Retention',paragraphs:['Kept for '+text]}]}),/placeholder/));
for(const change of [{version:'v1'},{effective:''},{sections:[]},{title:' '}] as Partial<LegalNotice>[])
 test('incomplete notice is refused: '+Object.keys(change)[0],()=>assert.throws(()=>validateNotice({...good,...change})));
test('shipped notices contain no draft placeholders',()=>{for(const kind of ['privacy','terms'] as const)publishedNotice(kind,PUBLISHED_NOTICES);});
