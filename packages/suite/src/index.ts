import type {Context} from '@deepseek-ai/cordis';
import type {SuiteDevelopment} from './host.js';
import type {Config} from './config.js';
export {Config,DEFAULT_RELEASE_DIRECTORY} from './config.js';
export type {TaskContextBoundary,TaskContextClearControl,TaskContextDropReason,TaskContextOutcome,TaskContextPacket,TaskContextPublishOptions,TaskContextResult,TaskContextStatus,TaskContextStatusOptions} from './task-context.js';
export type {SuiteDevelopment} from './host.js';
export const name='omnisurge-suite-client-runtime';
export const inject:string[]=[];
export function apply(_ctx:Context,_config?:Config):void{}
