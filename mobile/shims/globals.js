import { Buffer as B } from 'buffer';
import P from './process.js';
export const Buffer = B;
export const process = globalThis.process || P;
