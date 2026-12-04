// Thin Workers wrapper (022do: all logic lives in src/lib/runtime.mjs and is
// tested end-to-end locally with mocked bindings; this file only adapts the
// Workers platform types). Deploys only under an approved stage application.

import { WorkflowEntrypoint } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { runWorkflowJob, runScheduled, StepHalt } from './lib/runtime.mjs';

// Convert lib-level StepHalt into platform semantics (022do W3):
// retryable -> plain Error (step retry policy applies);
// non-retryable -> NonRetryableError (platform must NOT retry the step).
function convertStepErrors(step) {
  return {
    async do(name, configOrFn, maybeFn) {
      const fn = typeof configOrFn === 'function' ? configOrFn : maybeFn;
      const config = typeof configOrFn === 'function' ? undefined : configOrFn;
      const wrapped = async () => {
        try {
          return await fn();
        } catch (e) {
          if (e instanceof StepHalt) {
            throw e.retryable ? new Error(e.message) : new NonRetryableError(e.message);
          }
          throw e;
        }
      };
      return config ? step.do(name, config, wrapped) : step.do(name, wrapped);
    },
  };
}

export class ExecutorWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    await runWorkflowJob(this.env, convertStepErrors(step), event.payload);
  }
}

export default {
  async scheduled(controller, env, ctx) {
    await runScheduled(env);
  },
};
