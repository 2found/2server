import type { Request } from "./resource-request";
import { usageError } from '../../shared/domain/codes';
import { report,reportDefault } from './output';
import { readData } from '../infrastructure/serialization';
export const count = (
  value: string | undefined,
  min: number,
  max: number,
  flag: string,
) => {
  if (!value || !/^\d+$/.test(value) || +value < min || +value > max)
    throw usageError(`${flag} must be ${min}..${max}`);
  return +value;
};

export function resourceContext(r: Request, serverName: string) {
  const { verb, resource, name, options } = r;
  const inspect = ["get", "describe"].includes(verb);
  const dry = () => {
    if (r.apply) return false;
    // A source file's plan has already said what it is about.
    reportDefault({resource: `${resource}/${name ?? serverName}`, applied: false});
    console.log(
      `${verb} ${resource} ${name ?? serverName}: pass --apply to execute${verb === "rollback" ? ". It returns to the release before this one; if none is kept, nothing changes" : ""}`,
    );
    return true;
  };
  const emit = (x: unknown) => { report(x); console.log(JSON.stringify(x, null, 2)); };
  const needName = () => {
    if (!name) throw usageError(`${verb} ${resource} requires NAME`);
    return name;
  };
  const spec = async () => {
    if (!options.spec) throw usageError("--spec <resource.json> is required");
    return readData(options.spec, JSON.parse);
  };
  return { inspect, dry, emit, needName, spec };
}
