import { HttpClient } from '../transport/http-client.js';
import { getAssets } from './search.js';
import { randomUUID } from 'node:crypto';
import { AppError, errorInfo, id } from '../core/errors.js';
import { withStudioEditSession } from '../studio/mcp.js';
import { parseAssetId } from './download.js';

export interface InsertOptions {
  place: string;
  parent?: string;
  name?: string;
  signal?: AbortSignal;
}
export async function insertAssets(
  inputs: string[],
  options: InsertOptions,
  connect = withStudioEditSession,
  read = getAssets,
) {
  const place = id(options.place);
  const ids = [...new Set(inputs.map(parseAssetId))];
  const parent = (options.parent ?? 'ServerStorage').replace(/^game\./, '');
  const name = options.name?.trim();
  if (
    !ids.length ||
    !/^[\p{L}\d_ -]+(?:\.[\p{L}\d_ -]+)*$/u.test(parent) ||
    (options.name !== undefined && (!name || ids.length !== 1 || /[\x00-\x1f.]/.test(name)))
  )
    throw new AppError('ARGUMENT_ERROR', 'Use a dot-separated parent and a single asset with --name.');
  const lookup = `assert(tostring(game.PlaceId)=="${place}", "Wrong place")
local p=game
for _,n in ipairs(string.split(${JSON.stringify(parent)},".")) do
 local nextParent=p:FindFirstChild(n)
 assert(nextParent,"Missing parent")
 for _,child in ipairs(p:GetChildren()) do assert(child==nextParent or child.Name~=n,"Ambiguous parent") end
 p=nextParent
end`;
  const hints: Record<number, string> = {
    1: 'Image',
    3: 'Audio',
    4: 'Mesh',
    10: 'Model',
    13: 'Decal',
    24: 'Animation',
    32: 'Package',
    40: 'MeshPart',
    62: 'Video',
  };
  const reading = read(new HttpClient({ signal: options.signal, retries: 0, timeoutMs: 4000, intervalMs: 125 }), ids);
  const connecting = connect(place, options.signal ?? new AbortController().signal, async (session) => {
    const [checked, details] = await Promise.all([
      session.execute(lookup + '\nreturn {ok=true}') as Promise<{ ok: boolean }>,
      reading,
    ]);
    if (!checked?.ok) throw new AppError('INVALID_RESPONSE', 'Parent not verified.');
    const results = [];
    for (const assetId of ids) {
      const marker = 'Asset_' + randomUUID().replaceAll('-', '');
      try {
        const detail = details.find((d) => d.assetId === assetId);
        // The official tool may reject standalone Images during its metadata lookup.
        // Choose exactly one insertion path before any write.
        if (detail?.typeId === 1) {
          await session.execute(
            lookup +
              `
local decal=Instance.new("Decal")
decal.Name="${marker}"
decal.Texture="rbxassetid://${assetId}"
decal.Parent=p
return {created=true}`,
          );
        } else
          await session.insert(assetId, 'game.' + parent, marker, detail?.typeId ? hints[detail.typeId] : undefined);
        const result = (await session.execute(
          lookup +
            `
local item=p:FindFirstChild("${marker}")
assert(item,"Insertion not confirmed")
${detail?.typeId === 1 ? `assert(item:IsA("Decal") and item.Texture=="rbxassetid://${assetId}")` : ''}
local base=${JSON.stringify(name ?? 'Asset_' + assetId)}
local candidate=base
local i=1
while p:FindFirstChild(candidate) do
 i+=1
 candidate=base.."_"..i
end
item.Name=candidate
return {path="game."..item:GetFullName(),className=item.ClassName}`,
        )) as { path: string; className: string };
        if (!result?.path) throw new AppError('INVALID_RESPONSE', 'Missing inserted path.');
        results.push({ assetId, state: 'verified', path: result.path, className: result.className });
      } catch (e) {
        results.push({ assetId, state: 'unverified', marker, error: errorInfo(e) });
        for (const skipped of ids.slice(ids.indexOf(assetId) + 1)) results.push({ assetId: skipped, state: 'skipped' });
        break;
      }
    }
    return results;
  });
  // Observe both failures even when Studio or metadata rejects before the other is ready.
  const [result] = await Promise.all([connecting, reading]);
  return result;
}
