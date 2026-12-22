import { InstancedMesh, Matrix4, type Mesh, type Object3D } from "three";

/** Mesh type guard that keeps three's default generics (`instanceof` widens them to `any`). */
export const isMesh = (object: Object3D): object is Mesh =>
  (object as Partial<Mesh>).isMesh === true;

/**
 * Replace meshes that share a geometry and material with one InstancedMesh per pair
 * (ARCHITECTURE.md §10.4). Only static environment meshes should be passed in: instanced
 * copies no longer follow their original parents. Returns how many groups were instanced.
 */
export function instanceRepeatedMeshes(root: Object3D, minCount = 3): number {
  root.updateMatrixWorld(true);
  const inverseRoot = new Matrix4().copy(root.matrixWorld).invert();
  const groups = new Map<string, Mesh[]>();
  root.traverse((object) => {
    if (!isMesh(object) || object instanceof InstancedMesh) return;
    const mesh = object;
    const material = mesh.material;
    if (Array.isArray(material)) return;
    const geometry = mesh.geometry;
    const key = `${geometry.uuid}:${material.uuid}:${mesh.userData["floor"] === true ? "f" : ""}`;
    const list = groups.get(key) ?? [];
    list.push(mesh);
    groups.set(key, list);
  });

  let instanced = 0;
  const local = new Matrix4();
  for (const meshes of groups.values()) {
    const first = meshes[0];
    if (!first || meshes.length < minCount) continue;
    const batch = new InstancedMesh(first.geometry, first.material, meshes.length);
    batch.name = `Instanced_${first.name}`;
    batch.userData = { ...first.userData, instanced: meshes.length };
    meshes.forEach((mesh, i) => {
      local.multiplyMatrices(inverseRoot, mesh.matrixWorld);
      batch.setMatrixAt(i, local);
      mesh.removeFromParent();
    });
    batch.instanceMatrix.needsUpdate = true;
    batch.computeBoundingSphere();
    root.add(batch);
    instanced += 1;
  }
  return instanced;
}
