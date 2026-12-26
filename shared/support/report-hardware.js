// Coarse bucket helpers. No CPU model, serial, memory byte count or build IDs.
export const threadBucket=n=>Number.isSafeInteger(n)&&n>0 ? n<=2?"1-2":n<=4?"3-4":n<=8?"5-8":n<=16?"9-16":"17+" : undefined;
export const ramBucket=n=>Number.isFinite(n)&&n>0 ? n<4?"under-4GiB":n<8?"4-8GiB":n<16?"8-16GiB":n<32?"16-32GiB":"32GiB-plus":undefined;
