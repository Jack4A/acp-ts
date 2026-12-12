'use strict';
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.moduleURL)
  .then(module => module.default(workerData.tool))
  .then(() => parentPort.postMessage(true), () => parentPort.postMessage(false));
