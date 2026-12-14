import * as dotenv from 'dotenv';

export const dotenvResult = dotenv.config();
export const l1GraphSchema = process.env.L1_GRAPH_SCHEMA || 'sgd3';
export const l2GraphSchema = process.env.L2_GRAPH_SCHEMA || 'sgd2';
