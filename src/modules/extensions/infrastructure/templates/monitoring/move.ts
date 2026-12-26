import { quote } from "../../../../../shared/infrastructure/process";
import type { Config } from "../../../../config/application/config";
import { composeUnit,composeUp } from "../../../application/move";
import { extensionProject } from '../../../application/stateful';
import { instanceName,instanceRoot } from '../../../domain/instance';
import { digestUnit } from "./digest";
import { securityUnit } from "./security-posture";

// The whole stack lives in one root; its named volumes (metrics history, alert
// state) are found on the old VM. It starts only once the move opens.
export function monitoringMove(c: Config) {
  const root = instanceRoot(c, "/opt/2server/monitoring");
  const project = c.instance ? extensionProject(c, "monitoring") : "two-server-monitoring";
  const runtimeUnit = c.instance ? extensionProject(c, "runtime-metrics") : `two-${c.name}-runtime-metrics`;
  return {blockers: [], unit: composeUnit({
    name: instanceName(c, "monitoring"), project, paths: [root],
    timers: [`${runtimeUnit}.timer`, `${securityUnit(c)}.timer`, `${digestUnit(c)}.timer`],
    up: composeUp(project, `-f ${quote(`${root}/compose.json`)}`),
  })};
}
