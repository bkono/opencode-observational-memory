import random
random.seed(7)
names=["ledger","auth","billing","search","render","queue","cache","router","schema","metrics","mailer","upload","session","audit"]
for i,n in enumerate(names):
    lines=[f"// module {n}: part of the fake platform used for an OM live test",""]
    secret=f"{n.upper()}_MAGIC = {1000+i*37}"
    lines.append(f"export const {secret};")
    for j in range(60):
        fn=f"{n}Step{j}"
        lines.append(f"export function {fn}(input: number[]): number {{")
        lines.append(f"  // {n} step {j}: folds the input with a weighted rolling sum and clamps the result")
        lines.append(f"  let acc = {random.randint(1,99)};")
        lines.append(f"  for (const value of input) acc = (acc * {random.randint(2,9)} + value) % {random.randint(1000,9999)};")
        lines.append(f"  return Math.max(0, acc - {random.randint(1,50)});")
        lines.append("}")
        lines.append("")
    open(f"src/{n}.ts","w").write("\n".join(lines))
