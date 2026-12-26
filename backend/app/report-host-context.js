import os from "node:os";
import {threadBucket,ramBucket} from "../../shared/support/report-hardware.js";

// Explicit detailed report request only; never enumerate CPU/GPU/device names.
export function hostReportContext(machine=os) {
  const platform=machine.platform();
  const arch=machine.arch();
  const details={hardwareSource:"local-server",runtimeArch:["x64","ia32","arm64","arm"].includes(arch)?arch:undefined};
  if(platform==="win32"){
    const m=/^10\.0\.(\d+)$/.exec(machine.release());
    if(m)details.osVersion=Number(m[1])>=22000?"windows-11-kernel-era":"windows-10-kernel-era";
  }
  details.cpuThreads=threadBucket(machine.availableParallelism?.());
  details.ram=ramBucket(machine.totalmem()/1073741824);
  return details;
}
