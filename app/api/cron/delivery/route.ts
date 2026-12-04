import { NextRequest } from "next/server";
import { runDeliveryCron } from "../_cronHandler";

export const maxDuration = 180;

export async function GET(req: NextRequest) {
  return runDeliveryCron(req);
}
