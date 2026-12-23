import { z } from "zod";
import { CloudKitError } from "./cloudkit.js";
import { dailyInput } from "./calorie-nutrition.js";
import { dateKey } from "./calorie-nutrition-time.js";
import { describeJournalSchema } from "./calorie-records.js";
import type { ProductTool } from "./worker.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu).transform(value=>value.toLowerCase());
const confirmedDay = dailyInput.extend({requestId:uuid,confirm:z.literal(true)});
const dailyContext = confirmedDay.extend({
  weightKilograms:z.number().positive().nullable(),
  note:z.string().max(20000),
  cycle:z.strictObject({enabled:z.boolean(),latestPeriodStart:z.iso.datetime({offset:true}).nullish(),typicalCycleDays:z.number().int().positive().nullish()}),
});
const routineCheckIn = confirmedDay.extend({routineId:uuid,completed:z.boolean()});
const schemas = {set_daily_context:dailyContext,set_routine_check_in:routineCheckIn};
export const calorieHostedActionNames = Object.keys(schemas);
const resultRecord = <K extends string>(kind:K) => z.strictObject({
  kind:z.literal(kind),id:z.string().min(1),version:z.uuid(),modifiedAt:z.number().int().safe(),data:z.record(z.string(),z.json()),
});
const returnedDay=z.strictObject({date:z.iso.date(),timezone:z.string().min(1).max(80)});
const contextResult = returnedDay.extend({weight:resultRecord("weightEntry").nullable(),note:resultRecord("dailyNote").nullable(),cycle:resultRecord("cycleContext")});
const checkInResult = returnedDay.extend({routineId:uuid,completed:z.boolean(),checkIn:resultRecord("checkIn").nullable()});

export function parseCalorieHostedAction(name:string,args:unknown):unknown {
  const schema=Object.hasOwn(schemas,name)?schemas[name as keyof typeof schemas]:undefined;
  return schema?schema.parse(args):args;
}
function belongsToDay(timestamp:unknown,day:z.infer<typeof dailyInput>) {
  const date=z.iso.datetime({offset:true}).safeParse(timestamp);
  if (!date.success) return false;
  try { return dateKey(Date.parse(date.data),day.timezone)===day.date; } catch { return false; }
}
export function checkCalorieHostedActionResult(name:string,args:unknown,data:unknown) {
  if (name==="set_daily_context") {
    const input=dailyContext.parse(args), result=contextResult.safeParse(data);
    if(!result.success||result.data.date!==input.date||result.data.timezone!==input.timezone||
      (input.weightKilograms===null)!==(result.data.weight===null)||
      (input.note.trim()==="")!==(result.data.note===null)||
      (result.data.weight!==null&&(result.data.weight.id!==input.requestId||result.data.weight.data.kilograms!==input.weightKilograms||!belongsToDay(result.data.weight.data.date,input)))||
      (result.data.note!==null&&(result.data.note.id!==input.date||result.data.note.data.text!==input.note.trim()))||
      result.data.cycle.id!==describeJournalSchema("cycleContext").id||
      result.data.cycle.data.enabled!==input.cycle.enabled||
      result.data.cycle.data.typicalCycleDays!==(input.cycle.typicalCycleDays??null)||
      result.data.cycle.data.latestPeriodStart!==(input.cycle.latestPeriodStart==null?null:
        new Date(input.cycle.latestPeriodStart).toISOString().replace(/\.\d{3}Z$/u,"Z"))) throw new CloudKitError("indeterminate","The hosted daily context result could not be confirmed.");
  }
  if (name==="set_routine_check_in") {
    const input=routineCheckIn.parse(args),result=checkInResult.safeParse(data);
    if(!result.success||result.data.routineId!==input.routineId||result.data.date!==input.date||
      result.data.timezone!==input.timezone||result.data.completed!==input.completed||
      input.completed!==(result.data.checkIn!==null)||
      (result.data.checkIn!==null&&(typeof result.data.checkIn.data.routineID!=="string"||result.data.checkIn.data.routineID.toLowerCase()!==input.routineId||!belongsToDay(result.data.checkIn.data.date,input)))) throw new CloudKitError("indeterminate","The hosted routine check-in result could not be confirmed.");
  }
}
function tool(description:string,schema:z.ZodType):ProductTool {
  return {description,schema:z.toJSONSchema(schema,{io:"input"}),write:true,destructive:true,async call(){
    throw new CloudKitError("unsupported","This action requires hosted journal authority.");
  }};
}
export const calorieHostedActionTools:Record<string,ProductTool> = {
  set_daily_context:tool("Replace the selected local day's weight and note and set the global cycle context atomically. Null weight removes all weights for that day; blank note removes that date's note. Omitted optional cycle date or duration clears it. Read current values and preserve them unless the user explicitly requests a change. Confirm the complete replacement and retain the stable request ID on retry.",dailyContext),
  set_routine_check_in:tool("Set the selected routine and local day to the explicitly confirmed completed or incomplete state. True creates one check-in only if absent for an active routine; false removes matching check-ins for that local day. Retain the stable request ID on retry.",routineCheckIn),
};
