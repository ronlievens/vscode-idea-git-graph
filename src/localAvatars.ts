import { gitText } from './gitProcess';

type Identity = { author:string; email?:string; avatarName?:string };

export async function resolveAvatars(root:string, rows:Identity[], signal:AbortSignal) {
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
      batch.forEach((contact,index) => {
        const canonical = mapped[index].replace(/\s*<[^>]*>$/, '').trim();
        for (const row of identities.get(contact)!) {
          const resolved = mapped[index] !== contact ? canonical : row.email === email ? name : undefined;
          if (resolved) row.avatarName = resolved.slice(0,256);
        }
      });
    }
  } catch { signal.throwIfAborted(); } // Missing mailmap support leaves the original author initials.
}
