import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnchorHostedTool } from "../private-icloud/anchor-hosted-policy.js";
import { isSafeHostedAnchorRecord, projectMcpRecord } from "../private-icloud/anchor-hosted-records.js";
import { checkQuarterMutationReceipt, checkQuarterReview, hasDuplicateJsonKeys } from "../private-icloud/anchor-quarter-goal-policy.js";
import { HOSTED_ROUTES,routeForActivation } from "../hosted.js";

const id="11111111-1111-4111-8111-111111111111",other="22222222-2222-4222-8222-222222222222";
const generation="33333333-3333-4333-8333-333333333333",basis="a".repeat(64);
const identity={quarter:"2027Q1",requestId:id,confirm:true};
const definition={pillarID:"learning",name:null,outcome:"Synthetic outcome",commitment:"Synthetic commitment"};
const goal={...definition,quarter:identity.quarter,generation};
const assignment={itemKind:"checklistItem",itemID:id,link:"goal",pillarID:definition.pillarID,goalGeneration:generation};
const attributed={sourceKind:"actualEntry",sourceID:id,sourceVersion:other,basisVersion:basis,link:"goal",pillarID:"learning",goalGeneration:generation,derivedAt:"2027-03-14T12:00:00Z"};
const attributionAction={...identity,action:"set_quarter_activity_attributions",items:[{...attributed,expectedVersion:null}]};
const deleteOccurrence={requestId:id,confirm:true,action:"delete_schedule_occurrence",id,expectedVersion:other,
  day:"2027-03-08",timeZone:"America/Los_Angeles",expectedExclusionVersion:null};
const row=(kind:string,id:string,payload:object|null)=>({kind,id,payload:payload===null?null:JSON.stringify(payload)});
const execute=(args:unknown,native=false)=>parseAnchorHostedTool("anchor_hosted_execute",args,native);

test("quarterly goal and occurrence actions require exact safe fields and restrict derived attribution and private preservation to native calls",()=>{
  const save={...identity,action:"save_quarter_goal",...definition,expectedVersion:null};
  assert.deepEqual(execute(save),save);
  for(const invalid of [{...save,name:"Needs review"},{...save,pillarID:other,name:null},{...save,outcome:"  "},{...save,privateNote:"hidden"},{...save,confirm:false}]) {
    assert.throws(()=>execute(invalid));
  }
  const imported={...identity,action:"import_quarter_goals",goals:[definition,{...definition,pillarID:"pay",name:"Other"}]};
  assert.deepEqual(execute(imported),imported);
  assert.throws(()=>execute({...imported,goals:[definition,{...definition,pillarID:"pay",name:" LEARNING "}]}));
  assert.throws(()=>execute({...imported,goals:[definition,definition]}));
  const set={...identity,action:"set_quarter_goal_assignment",...assignment,expectedVersion:null,expectedItemVersion:other};
  assert.deepEqual(execute(set),set);
  for(const invalid of [{...set,goalGeneration:null},{...set,link:"automatic"},{...set,itemKind:"privateTextChecklist"},{...set,normalizedTitle:"hidden"}]) assert.throws(()=>execute(invalid));
  assert.deepEqual(execute({...set,link:"automatic",pillarID:null,goalGeneration:null}),{...set,link:"automatic",pillarID:null,goalGeneration:null});
  assert.throws(()=>execute(attributionAction));
  assert.deepEqual(execute(attributionAction,true),attributionAction);
  for(const item of [{...attributed,sourceVersion:null},{...attributed,basisVersion:null},{...attributed,normalizedTitle:"hidden"},{...attributed,learnedKeywords:["hidden"]}])
    assert.throws(()=>execute({...attributionAction,items:[{...item,expectedVersion:null}]},true));
  assert.throws(()=>execute({...attributionAction,items:[...attributionAction.items,...attributionAction.items]},true));
  assert.deepEqual(execute(deleteOccurrence),deleteOccurrence);
  assert.throws(()=>execute({...deleteOccurrence,preservePrivate:true}));
  assert.deepEqual(execute({...deleteOccurrence,preservePrivate:true},true),{...deleteOccurrence,preservePrivate:true});
  assert.throws(()=>execute({...deleteOccurrence,externalEventKey:"hidden"},true));
});

test("hosted quarterly record identities and exclusion projections admit no private title rules or provider identifiers",()=>{
  const goalRecord=row("quarterGoal","2027Q1/learning",goal);
  assert.equal(isSafeHostedAnchorRecord(goalRecord as Parameters<typeof isSafeHostedAnchorRecord>[0]),true);
  const records=[row("quarterGoalAssignment",id,assignment),row("quarterGoalPreference","automaticReview",{enabled:false}),
    row("quarterActivityAttribution",`actualEntry/${id}`,attributed),row("quarterActivityAttribution",`actualEntry/${id}`,{...attributed,sourceVersion:null,basisVersion:null}),
    row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[id]}),row("planRemoval",id,{blockID:id})];
  for(const record of records) {
    assert.equal(isSafeHostedAnchorRecord(record as Parameters<typeof isSafeHostedAnchorRecord>[0]),true);
    assert.equal(isSafeHostedAnchorRecord({...record,id:"private-provider-key"} as Parameters<typeof isSafeHostedAnchorRecord>[0]),false);
    assert.equal(isSafeHostedAnchorRecord({...record,id:"private-provider-key",payload:null} as Parameters<typeof isSafeHostedAnchorRecord>[0]),false);
  }
  const leaks=[row("quarterGoal","2027Q1/learning",{...goal,privateNote:"hidden"}),row("quarterGoal","2027Q1/pay",goal),
    row("quarterGoalAssignment",other,assignment),row("quarterActivityAttribution",`actualEntry/${id}`,{...attributed,normalizedTitle:"hidden"}),
    row("quarterActivityAttribution",`actualEntry/${id}`,{...attributed,sourceVersion:null}),
    row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[id,id]}),
    row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[id],eventKey:"private"})];
  for(const record of leaks)assert.equal(isSafeHostedAnchorRecord(record as Parameters<typeof isSafeHostedAnchorRecord>[0]),false);
  const duplicate={...goalRecord,payload:'{"outcome":"hidden duplicate",'+goalRecord.payload!.slice(1)} as Parameters<typeof projectMcpRecord>[0];
  assert.equal(isSafeHostedAnchorRecord(duplicate),false);
  const escaped={...goalRecord,payload:'{"\\u006futcome":"hidden duplicate",'+goalRecord.payload!.slice(1)} as Parameters<typeof projectMcpRecord>[0];
  assert.equal(isSafeHostedAnchorRecord(escaped),false);
  assert.equal(hasDuplicateJsonKeys('{"outer":[{"value":1,"value":2}]}'),true);
  assert.equal(hasDuplicateJsonKeys('{"outer":[{"value":1},{"value":2}]}'),false);
  const quoted=row("quarterGoal","2027Q1/learning",{...goal,outcome:'A valid quoted "name": example'});
  assert.equal(isSafeHostedAnchorRecord(quoted as Parameters<typeof isSafeHostedAnchorRecord>[0]),true);
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_get_record",{kind:"quarterGoal",id:"private-provider-key"}));
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_list_records",{kind:"routineOccurrenceExclusion",afterID:"private-provider-key"}));
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_list_records",{kind:"routineOccurrenceExclusion",afterID:""}));
  assert.deepEqual(parseAnchorHostedTool("anchor_hosted_list_records",{kind:"routineOccurrenceExclusion"}),{kind:"routineOccurrenceExclusion"});
  assert.deepEqual(parseAnchorHostedTool("anchor_hosted_get_record",{kind:"quarterGoal",id:"2027Q1/learning"}),{kind:"quarterGoal",id:"2027Q1/learning"});
});

const week={quarter:"2027Q1",weekStart:"2027-03-08",timeZone:"America/Los_Angeles"};
const weekHeader={...week,from:"2027-03-08T08:00:00Z",to:"2027-03-14T12:00:00Z",asOf:"2027-03-14T12:00:00Z",sequence:4,basisVersion:basis};
const totals={recordedSeconds:100,goalSeconds:50,unrelatedSeconds:10,reviewSeconds:15,missingSeconds:20,staleSeconds:5};
const weekly={...weekHeader,totals,rows:[{pillarID:"learning",goalGeneration:generation,recordedSeconds:50,linkedItemCount:3,completedItemCount:2}],nextOffset:null};

test("weekly and review reads enforce exact DST-local week, disjoint elapsed totals, freshness, pagination and privacy",()=>{
  const summary="anchor_hosted_get_quarter_goal_review",items="anchor_hosted_list_quarter_review_items";
  assert.deepEqual(checkQuarterReview(summary,week,weekly),weekly);
  for(const invalid of [{...weekly,from:"2027-03-08T07:00:00Z"},{...weekly,to:"2027-03-15T07:00:00Z"},
    {...weekly,totals:{...totals,missingSeconds:0}},{...weekly,rows:[weekly.rows[0],weekly.rows[0]]},
    {...weekly,rows:[{...weekly.rows[0],completedItemCount:4}]},{...weekly,nextOffset:3},{...weekly,privateNote:"hidden"}]) {
    assert.throws(()=>checkQuarterReview(summary,week,invalid));
  }
  assert.throws(()=>checkQuarterReview(summary,{...week,weekStart:"2027-03-07"},weekly));
  const item={sourceKind:"checklistItem",sourceRole:"Checklist",sourceID:id,sourceVersion:other,title:"Synthetic checklist",occurredAt:"2027-03-08T08:00:00Z",complete:true,assignmentVersion:null,
    attribution:{status:"stale",link:null,pillarID:null,goalGeneration:null,derivedAt:weekHeader.from}};
  const next={...item,occurredAt:"2027-03-14T08:00:00Z",complete:false};
  const review={...weekHeader,to:"2027-03-15T07:00:00Z",items:[item,next],nextOffset:null};
  assert.deepEqual(checkQuarterReview(items,{...week,onlyNeedsReview:true},review),review);
  const future={...item,sourceKind:"planBlock",sourceRole:"Schedule",sourceID:other,complete:null,occurredAt:"2027-03-15T06:00:00Z"};
  assert.deepEqual(checkQuarterReview(items,week,{...review,items:[future]}),{...review,items:[future]});
  const recorded={...future,sourceRole:"Recorded"};
  assert.deepEqual(checkQuarterReview(items,week,{...review,items:[future,recorded]}),{...review,items:[future,recorded]});
  for(const invalid of [{...review,items:[item,item]},{...review,to:"2027-03-14T12:00:00Z"},
    {...review,items:[{...item,attribution:{...item.attribution,link:"goal",pillarID:"learning",goalGeneration:generation}}]},
    {...review,items:[{...item,privateRule:"hidden"}]},{...review,items:[{...future,complete:true}]},{...review,items:[{...future,sourceRole:"Checklist"}]},
    {...review,items:[{...item,assignmentVersion:id,attribution:{status:"explicit",link:"unrelated",pillarID:null,goalGeneration:null,derivedAt:null}}]}]) {
    assert.throws(()=>checkQuarterReview(items,{...week,onlyNeedsReview:true},invalid));
  }
});

test("category drift reads reject wrong range, duplicates, private fields and invented deltas for missing records",()=>{
  const name="anchor_hosted_get_category_drift",query={from:"2027-03-08T08:00:00Z",to:"2027-03-14T12:00:00Z",timeZone:"America/Los_Angeles"};
  const category={category:"Study",plannedSeconds:100,recordedSeconds:90,missingCount:0,addedSeconds:0,recoveredSeconds:10,medianStartShiftSeconds:-120,deltaSeconds:-10};
  const data={...query,sequence:4,asOf:query.to,rows:[category],nextOffset:null};
  assert.deepEqual(checkQuarterReview(name,query,data),data);
  assert.deepEqual(checkQuarterReview(name,query,{...data,rows:[{...category,missingCount:1,deltaSeconds:null}]}),{...data,rows:[{...category,missingCount:1,deltaSeconds:null}]});
  for(const invalid of [{...data,to:"2027-03-15T12:00:00Z"},{...data,rows:[category,category]},
    {...data,rows:[{...category,missingCount:1}]},{...data,rows:[{...category,deltaSeconds:12}]},{...data,rows:[{...category,category:"private title"}]},{...data,rows:[{...category,providerID:"hidden"}]}])
    assert.throws(()=>checkQuarterReview(name,query,invalid));
});

test("quarterly applied receipts bind exact requested identities, generation labels and occurrence suppression",()=>{
  const save={...identity,action:"save_quarter_goal",...definition,expectedVersion:null};
  const stored=row("quarterGoal","2027Q1/learning",goal);
  checkQuarterMutationReceipt(save,[stored]);
  assert.throws(()=>checkQuarterMutationReceipt(save,[{...stored,id:"2027Q1/pay"}]));
  assert.throws(()=>checkQuarterMutationReceipt(save,[row("quarterGoal","2027Q1/learning",{...goal,commitment:"Wrong"})]));
  const remove={...identity,action:"delete_quarter_goal",pillarID:"learning",expectedVersion:id};
  checkQuarterMutationReceipt(remove,[{...stored,payload:null}]);
  assert.throws(()=>checkQuarterMutationReceipt(remove,[stored]));
  const set={...identity,action:"set_quarter_goal_assignment",...assignment,expectedVersion:null,expectedItemVersion:other};
  checkQuarterMutationReceipt(set,[row("quarterGoalAssignment",id,assignment)]);
  assert.throws(()=>checkQuarterMutationReceipt(set,[row("quarterGoalAssignment",id,{...assignment,goalGeneration:other})]));
  const automatic={...set,link:"automatic",pillarID:null,goalGeneration:null};
  checkQuarterMutationReceipt(automatic,[]);
  assert.throws(()=>checkQuarterMutationReceipt({...automatic,expectedVersion:other},[]));
  checkQuarterMutationReceipt({...automatic,expectedVersion:other},[row("quarterGoalAssignment",id,null)]);
  checkQuarterMutationReceipt(attributionAction,[row("quarterActivityAttribution",`actualEntry/${id}`,attributed)]);
  assert.throws(()=>checkQuarterMutationReceipt(attributionAction,[row("quarterActivityAttribution",`actualEntry/${id}`,{...attributed,basisVersion:"b".repeat(64)})]));
  const tombstone=row("planBlock",id,null),marker=row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[id]});
  checkQuarterMutationReceipt(deleteOccurrence,[tombstone,marker]);
  checkQuarterMutationReceipt(deleteOccurrence,[tombstone,row("planRemoval",id,{blockID:id})]);
  const oldDelete={requestId:id,confirm:true,action:"delete_plan_block",id,expectedVersion:other};
  checkQuarterMutationReceipt(oldDelete,[tombstone,row("planRemoval",id,{blockID:id})]);
  assert.throws(()=>checkQuarterMutationReceipt(oldDelete,[tombstone]));
  assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone]));
  assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone,row("routineOccurrenceExclusion",`${other}/2027-03-09`,{templateID:other,day:"2027-03-09",removedBlockIDs:[id]})]));
  assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone,row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[other]})]));
});

test("scheduled deletion receipts may preserve only the same block's exact safe historical actual",()=>{
  const data={title:"Recorded work",start:"2027-03-08T08:00:00Z",end:"2027-03-08T08:10:00Z",sourcePlanID:id,privateDeletionProtected:false};
  const actual=row("actualEntry",id,{...data,sourceSessionID:other});
  const safe=actual as Parameters<typeof isSafeHostedAnchorRecord>[0];
  assert.equal(isSafeHostedAnchorRecord(safe),true);
  assert.equal(isSafeHostedAnchorRecord(row("actualEntry",id,data) as typeof safe),true);
  for(const invalid of [{...data,sourceSessionID:null},{...data,sourceSessionID:"external-session-key"},{...data,sourceSessionID:"11111111-1111-0111-1111-111111111111"},
    {...data,sourceSessionID:"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"},
    {...data,sourceSessionID:other,sourcePlanID:null},{...data,sourceSessionID:other,sourcePlanID:other},{...data,privateNote:"hidden"}]) {
    assert.equal(isSafeHostedAnchorRecord(row("actualEntry",id,invalid) as typeof safe),false);
  }
  assert.equal(isSafeHostedAnchorRecord({...safe,id:"external-actual-key"}),false);
  assert.equal(isSafeHostedAnchorRecord({...safe,payload:'{"sourceSessionID":"hidden value",'+safe.payload!.slice(1)}),false);
  const tombstone=row("planBlock",id,null),marker=row("planRemoval",id,{blockID:id});
  const recurring=row("routineOccurrenceExclusion",`${other}/2027-03-08`,{templateID:other,day:"2027-03-08",removedBlockIDs:[id]});
  checkQuarterMutationReceipt(deleteOccurrence,[tombstone,actual,marker]);
  checkQuarterMutationReceipt(deleteOccurrence,[actual,recurring,tombstone]);
  checkQuarterMutationReceipt({...deleteOccurrence,preservePrivate:true},[tombstone,marker,actual]);
  for(const invalid of [{...actual,id:other},{...actual,payload:null},row("actualEntry",id,{...data,sourcePlanID:null}),row("actualEntry",id,{...data,sourcePlanID:other})]) {
    assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone,marker,invalid]));
  }
  assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone,actual]));
  assert.throws(()=>checkQuarterMutationReceipt(deleteOccurrence,[tombstone,marker,actual,recurring]));
  assert.throws(()=>checkQuarterMutationReceipt({...deleteOccurrence,action:"delete_plan_block"},[tombstone,marker,actual]));
});

test("priority replacement and clearing receipts may retire exactly one prior safe assignment",()=>{
  const input={action:"set_three_thing_title",day:"2027-03-08",slot:0,timeZone:"UTC",title:"Replacement priority",requestId:id,confirm:true,expectedVersion:generation};
  const priority=row("threeThing",`${input.day}/${input.slot}`,{day:input.day,slot:input.slot,thingID:id,title:input.title,isDone:false});
  const retired=row("quarterGoalAssignment",other,null);
  checkQuarterMutationReceipt(input,[]);
  assert.throws(()=>checkQuarterMutationReceipt({...input,expectedVersion:null},[]));
  checkQuarterMutationReceipt({...input,title:"",expectedVersion:null},[]);
  checkQuarterMutationReceipt(input,[priority]);
  checkQuarterMutationReceipt(input,[retired,priority]);
  checkQuarterMutationReceipt({...input,title:""},[{...priority,payload:null},retired]);
  assert.throws(()=>checkQuarterMutationReceipt({...input,expectedVersion:null},[priority,retired]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[priority,{...retired,id}]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[priority,{...retired,id:"external-provider-key"}]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[priority,{...retired,payload:JSON.stringify(assignment)}]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[priority,retired,retired]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[retired]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[{...priority,id:`${input.day}/1`},retired]));
  assert.throws(()=>checkQuarterMutationReceipt(input,[{...priority,payload:null},retired]));
  const duplicate={...priority,payload:'{"isDone":true,'+priority.payload!.slice(1)};
  assert.throws(()=>checkQuarterMutationReceipt(input,[duplicate,retired]));
  assert.equal(isSafeHostedAnchorRecord(duplicate as Parameters<typeof isSafeHostedAnchorRecord>[0]),false);
  assert.throws(()=>checkQuarterMutationReceipt(input,[row("threeThing",priority.id,{day:input.day,slot:input.slot,thingID:other,title:input.title,isDone:false}),retired]));
  assert.throws(()=>checkQuarterMutationReceipt({...input,title:""},[priority,retired]));
});

test("new review tools require the selected hosted Anchor marker and only its existing read scope",()=>{
  const base=HOSTED_ROUTES["/anchor/mcp"]!;
  for(const name of ["anchor_hosted_get_quarter_goal_review","anchor_hosted_list_quarter_review_items","anchor_hosted_get_category_drift"]) {
    assert.equal(routeForActivation(base,["anchor","anchor-icloud-read","anchor-icloud"]).toolScopes?.[name],undefined);
    assert.deepEqual(routeForActivation(base,["anchor-icloud-read","anchor-hosted-journal"]).toolScopes?.[name],["anchor.read"]);
  }
  assert.equal(routeForActivation(base,["anchor-icloud-read","anchor-hosted-journal"]).toolScopes?.anchor_hosted_execute,undefined);
});

test("Anchor pillar records round trip and validate the requested group",()=>{
  const save={...identity,action:"save_quarter_goal",...definition,group:"wealth",expectedVersion:null};
  assert.deepEqual(execute(save),save);
  const record=row("quarterGoal","2027Q1/learning",{...goal,group:"wealth"});
  checkQuarterMutationReceipt(save,[record]);
  assert.throws(()=>checkQuarterMutationReceipt({...save,group:"health"},[record]));
  assert.throws(()=>execute({...save,group:"learning"}));
  const item={...attributionAction.items[0],link:"pillar",pillarID:"health",goalGeneration:null};
  const native={...attributionAction,items:[item]};
  assert.deepEqual(execute(native,true),native);
  assert.throws(()=>execute(native));
  for(const change of [{goalGeneration:generation},{pillarID:"fitness"},{link:"goal",goalGeneration:generation}])
    assert.throws(()=>execute({...native,items:[{...item,...change}]},true));
  const rows=["wealth","health","relationships","personalFulfillment"].map((pillarID,i)=>({
    pillarID,recordedSeconds:i===0?50:0,linkedItemCount:3,completedItemCount:2}));
  const result={...weekly,rows};
  assert.deepEqual(checkQuarterReview("anchor_hosted_get_quarter_goal_review",week,result),result);
});
