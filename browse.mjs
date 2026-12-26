import { OPCUAClient, AttributeIds } from "node-opcua";

const endpoint = "opc.tcp://192.168.0.152:4840";

async function browse(client, session, nodeId, depth, results) {
  if (depth > 4) return;
  let refs;
  try {
    refs = await session.browse(nodeId);
  } catch { return; }
  for (const ref of refs.references || []) {
    const id = ref.nodeId.toString();
    const name = ref.browseName?.name || "";
    if (name && !results.some(r => r.id === id)) {
      results.push({ id, name, type: ref.nodeClass });
    }
    if ((name.toLowerCase().match(/prod|total|cavity|count|open|cnt|num/))) {
      // read value if it's a variable
      try {
        const dv = await session.read({ nodeId: ref.nodeId, attributeId: AttributeIds.Value });
        results[results.length - 1].value = dv.value?.value;
      } catch {}
    }
  }
}

async function main() {
  const client = OPCUAClient.create({ endpoint_must_exist: false, requestedSessionTimeout: 10000, connectionStrategy: { maxRetry: 0 } });
  try {
    await client.connect(endpoint);
    const session = await client.createSession();
    const results = [];
    // browse root
    const rootRefs = await session.browse("RootFolder");
    const objectsRef = rootRefs.references?.find(r => r.browseName?.name === "Objects");
    const objectsId = objectsRef ? objectsRef.nodeId : "ObjectsFolder";
    await browse(client, session, objectsId, 0, results);

    // filter interesting nodes
    const interesting = results.filter(r => /prod|total|cavity|count|open|shot|cnt|num|piece/i.test(r.name));
    console.log("=== INTERESTING TAGS ===");
    interesting.forEach(r => console.log(`${r.name}  [${r.id}]  value=${r.value !== undefined ? r.value : ''}  (${r.type})`));
    console.log("=== ALL NAMES (leaf-ish) ===");
    results.filter(r => r.name && !r.name.match(/^ns=|Root|Objects|Types|Views|Server$/i)).slice(0, 200).forEach(r => console.log(r.name));
    await session.close();
  } catch (e) {
    console.log("BROWSE ERROR:", e.message);
  } finally {
    try { await client.disconnect(); } catch {}
  }
}
main();
