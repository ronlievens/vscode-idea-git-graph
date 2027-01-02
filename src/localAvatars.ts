import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { gitText } from './gitProcess';

type Identity = { author:string; email?:string; avatarName?:string; avatarUri?:string };

export async function resolveAvatars(root:string, rows:Identity[], signal:AbortSignal,
  files?: { directories: string[]; mapping: Record<string,string>; uri: (path:string) => string }) {
  const resolvedFiles = new Map<string,string | undefined>();
  const identities = new Map<string,Identity[]>();
  for (const row of rows) {
    if (!row.email || /[<>\r\n\0]/.test(row.email + row.author) || row.email.length + row.author.length > 1024) continue;
    const contact = row.author + ' <' + row.email + '>';
    const group = identities.get(contact) ?? [];
    group.push(row);
    identities.set(contact,group);
  }
  if (!identities.size) return;
  try {
    const config = await gitText(root,['config','--local','--null','--get-regexp','^user[.](name|email)$'],{signal,maxBytes:65536}).catch(() => '');
    const local = (key:string) => config.split('\0').find(line => line.startsWith(key+'\n'))?.slice(key.length+1);
    const email = local('user.email'), name = local('user.name');
    const contacts = [...identities.keys()];
    for (let i=0; i<contacts.length; i+=256) {
      const batch = contacts.slice(i,i+256);
      const output = await gitText(root,['check-mailmap','--stdin'],{signal,input:batch.join('\n')+'\n',maxBytes:1<<20});
      const mapped = output.trimEnd().split('\n');
      if (mapped.length !== batch.length) continue;
      for (const [index, contact] of batch.entries()) {
        const address = /<([^<>]+)>$/.exec(mapped[index])?.[1].toLowerCase();
        const file = files && address && Object.prototype.hasOwnProperty.call(files.mapping, address) && files.mapping[address];
        if (files && typeof file === 'string' && !resolvedFiles.has(file) && resolvedFiles.size < 128 &&
            /^[a-z0-9_-]+[.](png|jpe?g|webp)$/i.test(file)) {
          resolvedFiles.set(file, undefined);
          for (const directory of files.directories) {
            signal.throwIfAborted();
            const path = join(directory, file);
            const stat = await lstat(path).catch(() => undefined);
            if (stat?.isFile() && stat.size <= 262144) {
              resolvedFiles.set(file, files.uri(path));
              break;
            }
          }
        }
        const canonical = mapped[index].replace(/\s*<[^>]*>$/, '').trim();
        for (const row of identities.get(contact)!) {
          const resolved = mapped[index] !== contact ? canonical : row.email === email ? name : undefined;
          const uri = file && resolvedFiles.get(file);
          if (uri) row.avatarUri = uri;
          if (resolved) row.avatarName = resolved.slice(0,256);
        }
      }
    }
  } catch { signal.throwIfAborted(); } // Missing mailmap support leaves the original author initials.
}
