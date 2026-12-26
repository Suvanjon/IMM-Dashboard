import { OPCUAClient, AttributeIds } from "node-opcua";

const endpoint = "opc.tcp://192.168.1.8:4840";

async function dump(client, session, nodeId, depth, prefix) {
  if (depth > 6) return;
  let refs;
  try { refs = await session.browse(nodeId); } catch { return; }
  for (const ref of refs.references || []) {
    const name = ref.browseName?.name || "";
    const id = ref.nodeId.toString();
    let val = "";
    try {
      const dv = await session.read({ nodeId: ref.nodeId, attributeId: AttributeIds.Value });
      val = dv.value?.value;
    } catch {}
    if (ref.nodeClass === 2) { // Variable
      console.log(`${prefix}${name}  [${id}]  = ${val}`);
    } else {
      console.log(`${prefix}${name}  [${id}]  (${ref.nodeClass})`);
      if (depth < 6) await dump(client, session, ref.nodeId, depth + 1, prefix + "  ");
    }
  }
}

async function main() {
  const client = OPCUAClient.create({ endpointMustExist: false });
  try {
    await client.connect(endpoint);
    const session = await client.createSession();
    const objects = await session.browse("ObjectsFolder");
    for (const ref of objects.references || []) {
      const name = ref.browseName?.name || "";
      if (/injection|alias/i.test(name)) {
        console.log(`\n=== ${name} ===`);
        await dump(client, session, ref.nodeId, 0, "  ");
      }
    }
    await session.close();
  } catch (e) {
    console.log("ERROR:", e.message);
  } finally {
    try { await client.disconnect(); } catch {}
  }
}
main();
