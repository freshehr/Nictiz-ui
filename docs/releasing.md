# Releasing a new version to Hetzner

> **Delete this box after 1.1.0 ships.** 1.1.0 goes out together with the
> stack. It works with an organisation's tenant in HAPI (`/fhir/org-a`). The
> stack version with those tenants refuses `/fhir/Patient`, which is what 1.0.0
> asks for, and 1.1.0's `values-hetzner.yaml` finds nothing on a stack without
> them. So deploy the stack, then this app right after it. The stack's upgrade
> runbook (`.claude/skills/upgrade-stack/SKILL.md`) also moves the existing
> patients to organisation A. The three files below already say `1.1.0` on
> `main`, so step 1 is done: it only needs the tag.

Four steps, in order. Replace `1.2.0` with the version you are cutting.

```bash
# 0 · Make sure main is what you want to ship
git checkout main && git pull

# 1 · Bump the version in three files (see below), then commit
git commit -am "release: 1.2.0"

# 2 · Tag and push — CI builds and publishes the image
git tag v1.2.0
git push origin main --follow-tags
#    → wait for the build-image workflow to go green (~5 min)

# 3 · Deploy
export KUBECONFIG=../freshehr-open-health-stack/terraform/envs/hetzner/kubeconfig
helm upgrade --install nictiz-ui charts/nictiz-ui \
  -n health-stack -f charts/nictiz-ui/values-hetzner.yaml
kubectl rollout status deploy/nictiz-ui -n health-stack

# 4 · Check the new tag is actually running
kubectl get pods -n health-stack -l app.kubernetes.io/name=nictiz-ui \
  -o custom-columns=NAME:.metadata.name,IMAGE:.spec.containers[*].image
```

Then run the checks under [Verify](../charts/nictiz-ui/README.md#verify).
Nothing picks up a new tag for you: the stack repo deploys its chart with
`terraform apply`, this one is installed by hand.

## The three files in step 1

All three get the **same** number:

| File | Field | Set to |
|---|---|---|
| `charts/nictiz-ui/values-hetzner.yaml` | `image.tag` | `"1.2.0"` ← **this one decides what runs** |
| `charts/nictiz-ui/Chart.yaml` | `version` + `appVersion` | `1.2.0` |
| `app/package.json` | `version` | `1.2.0` |

Optional pre-flight, the same gates CI runs:
`cd app && npm test && npm run build`, and `helm lint charts/nictiz-ui`.

## Four things that will bite you

**Commit the version bump _before_ tagging.** The image is built from the commit
the tag points at. Tag first and you publish a build whose chart still says the
old version.

**Tag the head of `main`.** Tagging an older commit publishes a build missing
everything after it, and the deploy still succeeds: correct chart, correct
pull, older app, no error anywhere. `git log --oneline $(git describe --tags
--abbrev=0 main)..main` should be empty once you have tagged.

**Docker tags drop the `v`.** Git tag `v1.2.0` publishes Docker tag `1.2.0`.
Writing `image.tag: "v1.2.0"` gives you `ErrImagePull`.

**Edit `values-hetzner.yaml`, not `values.yaml`.** The deploy command layers the
hetzner file on top, so it wins. Bumping only the base does nothing in
production. The base says `tag: latest`, which is how a rolling restart
silently changes which build is serving; `pullPolicy: IfNotPresent` is safe
only because the pinned tags are immutable.
