import { OPCUAClient, AttributeIds } from "node-opcua";

const ep = "opc.tcp://10.19.74.153:4840";
const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0 }, requestedSessionTimeout: 20000 });

try {
  await client.connect(ep);
  const session = await client.createSession();
  const nodes = [
    ["CycTime_Low", "ns=1;i=1441823"],
    ["ProdCount", "ns=1;s=ProductionCount"],
    ["MoldCavity", "ns=1;s=MoldCavity"],
  ];
  const toRead = nodes.map(([, nodeId]) => ({ nodeId, attributeId: AttributeIds.Value }));
  const results = await session.read(toRead);
  results.forEach((r, i) => {
    console.log(nodes[i][0] + " = " + (r.value?.value ?? null));
  });
  await session.close();
  await client.disconnect();
  console.log("OK — this is a machine");
} catch (e) {
  console.log("read failed:", e.message);
}
process.exit(0);
