export const mergeFlags = ['--no-ff', '--squash', '--ff-only'];
export const rebaseFlags = ['--autostash', '--autosquash', '--update-refs'];

export function mergeArguments(target: string, flag?: string) {
  if (flag && !mergeFlags.includes(flag)) throw new Error('Invalid merge option');
  return ['merge', ...(flag ? [flag] : []), target];
}

export function rebaseArguments(upstream: string, preserve: boolean, flags: string[] = []) {
  const update = flags.includes('--update-refs');
  return [...(update ? [] : ['-c', 'rebase.updateRefs=false']), '-c', 'rebase.abbreviateCommands=false',
    'rebase', '-i', preserve ? '--rebase-merges' : '--no-rebase-merges', '--reapply-cherry-picks',
    flags.includes('--autosquash') ? '--autosquash' : '--no-autosquash',
    flags.includes('--autostash') ? '--autostash' : '--no-autostash',
    ...(update ? ['--update-refs'] : []), upstream];
}
