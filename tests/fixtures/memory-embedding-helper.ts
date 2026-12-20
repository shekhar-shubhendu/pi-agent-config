import { chmodSync, writeFileSync } from "node:fs";

export function fakeHelper(path: string) {
  writeFileSync(path, `#!${process.execPath}\nimport('node:readline').then(({ createInterface }) => {
    console.log(JSON.stringify({modelKey:'test-model',dimensions:2}));
    const rl = createInterface({input:process.stdin});
    rl.on('line', line => {
      const {id, inputs} = JSON.parse(line);
      if (inputs.includes('hang forever')) return;
      if (inputs.includes('slow query')) return setTimeout(() => console.log(JSON.stringify({id,vectors:inputs.map(() => [1,0])})), 80);
      console.log(JSON.stringify({id, vectors:inputs.map(input=>input.includes('Unsupported') ? null : input.includes('CHANGELOG') || input.includes('release messaging') ? [1,0] : [0,1])}));
    });
  });\n`);
  chmodSync(path, 0o700);
}
