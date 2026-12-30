# POC 08 by hand: helm + kubectl

The workflow action **`infra`** creates only the AWS side (VPC, EKS, two Spot node groups, add-ons, IAM, ECR, DynamoDB) and pushes the app image. Everything inside the cluster you do yourself with `helm` and `kubectl`, step by step. (`apply` does all of it automatically.)

## Just looking (view-only access)

If the workflow `apply` deploys everything and you only want to **see** the Kubernetes objects:

1. In CloudShell run `aws sts get-caller-identity --query Arn --output text` (see step 0 below for which ARN to use; the root user is not accepted).
2. Repo variable `POC10_VIEWER_PRINCIPAL_ARNS` = `["<that ARN>"]`, then the next `apply` adds a read-only access entry (`AmazonEKSViewPolicy`: get/list/watch and pod logs; no Secrets, no exec, no changes).
3. Then:

```bash
aws eks update-kubeconfig --region ap-south-1 --name genai-poc10-lite
kubectl get nodes -L eks.amazonaws.com/capacityType,node.kubernetes.io/instance-type,poc10/pool
kubectl get all,ingress,hpa,pdb,networkpolicy -n poc10
kubectl describe pod -n poc10 -l app=ollama
kubectl logs -n poc10 deploy/chat
kubectl logs -n poc10 deploy/ollama -c pull-models
kubectl get pods -A -o wide
kubectl auth can-i delete pods -n poc10      # "no": view-only
```

The rest of this page is for doing the deployment by hand (`infra` action + admin access).

## Where to connect from

| Option | What you need | Good for |
|---|---|---|
| **AWS CloudShell** (recommended) | Nothing to install: open the console in **ap-south-1** → CloudShell icon. `aws` and `kubectl` are there; `helm` is one command (step 2). | Everything in this guide |
| Your laptop | AWS CLI v2, `kubectl`, `helm`, and credentials (`aws configure sso` or an IAM user's access key) | `kubectl port-forward` to open Ollama or the app in your own browser |

Either way the API server is public, so no VPN or bastion is needed; access is decided by IAM + an EKS **access entry**. GitHub Actions connects the same way (its deploy role created the cluster, so it is admin automatically).

## 0. One-time setup

1. Bootstrap done ([`bootstrap/`](../bootstrap/README.md)).
2. Find the identity you will use (in CloudShell or on the laptop):

   ```bash
   aws sts get-caller-identity --query Arn --output text
   ```

   - `arn:aws:iam::<acct>:user/<name>` → use it as is.
   - `arn:aws:sts::<acct>:assumed-role/<RoleName>/<session>` → use the **role** ARN: `arn:aws:iam::<acct>:role/<RoleName>`.
   - `arn:aws:iam::<acct>:root` → EKS access entries do not accept the root user. Create an IAM user (or role) with admin rights for yourself and sign in with it.
3. GitHub → repo **Settings → Secrets and variables → Actions → Variables** → new variable `POC10_ADMIN_PRINCIPAL_ARNS` = `["<that ARN>"]` (JSON list, with the quotes). Add both ARNs if you use CloudShell and the laptop with different identities.
4. **Actions → deploy poc-08-eks lite → Run workflow → `infra`** (~15–20 min). The run summary shows the image tag.

Auto-destroy still applies: the cluster is removed about `POC10_TTL_HOURS` (default 4) hours after it was created.

## 1. Connect

```bash
export AWS_REGION=ap-south-1 CLUSTER=genai-poc10-lite
aws eks update-kubeconfig --region $AWS_REGION --name $CLUSTER

kubectl get nodes -L eks.amazonaws.com/capacityType,node.kubernetes.io/instance-type,poc10/pool
kubectl describe node -l poc10/pool=llm | grep -A2 Taints      # poc10/llm=true:NoSchedule
kubectl get pods -A
aws eks list-pod-identity-associations --cluster-name $CLUSTER --output table
```

You should see 3 Spot nodes: 2 small ones (`poc10/pool=spot-arm64`) and 1 bigger one for the model (`poc10/pool=llm`, tainted so only Ollama runs there).

## 2. Install helm (once per CloudShell home)

```bash
curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
helm version
```

## 3. AWS Load Balancer Controller

Its IAM role is already linked to the ServiceAccount `kube-system/aws-load-balancer-controller` by a Pod Identity association, so no annotation is needed.

```bash
VPC_ID=$(aws eks describe-cluster --name $CLUSTER --query cluster.resourcesVpcConfig.vpcId --output text)
helm repo add eks https://aws.github.io/eks-charts && helm repo update
helm upgrade --install aws-load-balancer-controller eks/aws-load-balancer-controller \
  -n kube-system --version 3.6.2 \
  --set clusterName=$CLUSTER --set region=$AWS_REGION --set vpcId=$VPC_ID \
  --set serviceAccount.name=aws-load-balancer-controller --set replicaCount=1 --wait
kubectl get ingressclass                 # "alb"
```

## 4. metrics-server (for `kubectl top` and the HPA)

```bash
helm repo add metrics-server https://kubernetes-sigs.github.io/metrics-server/
helm upgrade --install metrics-server metrics-server/metrics-server -n kube-system --version 3.14.0 --wait
kubectl top nodes
```

## 5. Deploy the model server and the AI app

Get [`k8s/app.yaml`](k8s/app.yaml) into CloudShell: **Actions → Upload file** (download it from GitHub first), or `git clone` with a GitHub token.

```bash
export NAMESPACE=poc10 SERVICE_ACCOUNT=rag-chat HISTORY_TABLE=genai-poc10-lite-history HISTORY_TTL_DAYS=7
export OLLAMA_IMAGE=ollama/ollama:0.40.13 CHAT_MODEL=qwen3:1.7b EMBED_MODEL=nomic-embed-text
export LLM_PROVIDER=ollama BEDROCK_MODEL_ID=apac.amazon.nova-lite-v1:0 APP_VERSION=manual
export IMAGE=$(aws ecr describe-repositories --repository-names genai-poc10-lite-app \
  --query 'repositories[0].repositoryUri' --output text):latest

# Render: only these variables are replaced (the init script's own $VARs stay).
envsubst '$NAMESPACE $SERVICE_ACCOUNT $IMAGE $HISTORY_TABLE $AWS_REGION $HISTORY_TTL_DAYS $APP_VERSION $OLLAMA_IMAGE $CHAT_MODEL $EMBED_MODEL $LLM_PROVIDER $BEDROCK_MODEL_ID' \
  < app.yaml > app.rendered.yaml
kubectl apply --dry-run=server -f app.rendered.yaml   # check first

# The access key comes from SSM; it is never written to a file.
kubectl create namespace $NAMESPACE --dry-run=client -o yaml | kubectl apply -f -
KEY=$(aws ssm get-parameter --name /genai-poc10-lite/access-key --with-decryption --query Parameter.Value --output text)
kubectl -n $NAMESPACE create secret generic rag-chat-key --from-literal=key="$KEY"

kubectl apply -f app.rendered.yaml
```

Watch the model download (init container), then the app building its index:

```bash
kubectl -n $NAMESPACE get pods -o wide -w                     # ollama: Init:0/1 -> Running (1-3 min); Ctrl+C
kubectl -n $NAMESPACE logs deploy/ollama -c pull-models -f    # pull progress
kubectl -n $NAMESPACE exec deploy/ollama -c ollama -- ollama list
kubectl -n $NAMESPACE logs deploy/chat | grep -E 'index|warm'  # "index ready", 22 chunks
kubectl -n $NAMESPACE get ingress chat -w                      # wait for ADDRESS, Ctrl+C
```

Ask a question:

```bash
URL=http://$(kubectl -n $NAMESPACE get ingress chat -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')
curl -s $URL/api/info | jq
curl -sN -X POST -H "x-poc-key: $KEY" -H 'content-type: application/json' \
  -d '{"question":"What is the hotel limit per night in metros?"}' $URL/api/ask
echo "$URL"     # open in the browser; paste the key into the page
```

The answer streams as JSON lines: `sources` (which policy sections were retrieved), then `token`s, then `done` with tokens/second.

If the address never appears: `kubectl -n $NAMESPACE describe ingress chat` and `kubectl -n kube-system logs deploy/aws-load-balancer-controller --tail=50`.

## 6. Things to try

**Talk to the model directly** (port-forward; from the laptop you can also open it in a browser tool)

```bash
kubectl -n $NAMESPACE port-forward svc/ollama 11434:11434 &
curl -s localhost:11434/api/chat -d '{"model":"qwen3:1.7b","think":false,"stream":false,"messages":[{"role":"user","content":"Say hello in Marathi"}]}' | jq -r .message.content
kill %1
```

(port-forward goes through the API server, so the NetworkPolicy does not block it.)

**Where the model runs and what it costs in memory**

```bash
kubectl -n $NAMESPACE get pod -l app=ollama -o wide          # on the llm node
kubectl top pods -n $NAMESPACE                                # ollama ~2-3 GiB with both models loaded
kubectl get pods -A -o wide | grep "$(kubectl get nodes -l poc10/pool=llm -o jsonpath='{.items[0].metadata.name}')"  # only ollama + DaemonSets on the llm node
```

**NetworkPolicy: only the chat app may call Ollama**

```bash
kubectl run probe --rm -it --restart=Never --image=public.ecr.aws/docker/library/busybox:1.37 -- \
  wget -T 5 -qO- http://ollama.poc10.svc:11434/api/tags          # times out (blocked)
kubectl -n $NAMESPACE exec deploy/chat -- wget -T 5 -qO- http://ollama:11434/api/tags | head -c 200  # allowed
kubectl -n $NAMESPACE get networkpolicy
```

**Pod Identity (no keys in the pod) and the history table**

```bash
kubectl -n $NAMESPACE exec deploy/chat -- printenv | grep AWS_CONTAINER   # injected by the Pod Identity webhook
aws dynamodb scan --table-name $HISTORY_TABLE --query 'Items[].[question.S, model.S, latency_ms.N]' --output table
```

**Change the model without rebuilding anything**

```bash
kubectl -n $NAMESPACE set env deploy/ollama -c pull-models CHAT_MODEL=qwen3:0.6b
kubectl -n $NAMESPACE set env deploy/chat CHAT_MODEL=qwen3:0.6b
kubectl -n $NAMESPACE rollout status deploy/ollama --timeout=10m && kubectl -n $NAMESPACE rollout status deploy/chat
# ask the same question again and compare tokens/second and answer quality
```

**HPA under load** (the app's CPU; the model server is a single pod)

```bash
kubectl -n $NAMESPACE get hpa chat
kubectl run load --rm -it --restart=Never --image=public.ecr.aws/docker/library/busybox:1.37 -- \
  sh -c "while true; do wget -q -O- --post-data='' --header='x-poc-key: $KEY' 'http://chat.poc10.svc/api/burn?ms=400' >/dev/null; done"
# second CloudShell tab:
kubectl -n poc10 get hpa chat -w      # 2 -> 3..4 pods; stop the load pod and they scale back in ~1 min
```

(The load pod reaches the chat Service because `chat-from-anywhere` allows port 8080 from any source.)

**Spot interruption drill (drain the llm node)**

```bash
NODE=$(kubectl get nodes -l poc10/pool=llm -o jsonpath='{.items[0].metadata.name}')
kubectl drain $NODE --ignore-daemonsets --delete-emptydir-data
kubectl -n $NAMESPACE get pods -o wide        # ollama is Pending: no other node tolerates the taint
kubectl uncordon $NODE                        # it comes back and downloads the models again
```

This is why production keeps models on a volume or in the image, and runs more than one model server.

**Pod Security `restricted` in action**

```bash
kubectl -n $NAMESPACE run root-test --image=public.ecr.aws/docker/library/busybox:1.37 -- sleep 60   # rejected
```

## 7. Clean up

```bash
kubectl delete -f app.rendered.yaml      # deleting the Ingress removes the ALB
aws elbv2 describe-load-balancers --query 'LoadBalancers[].LoadBalancerName'   # genai-poc10-lite-alb gone
```

Then **Actions → deploy poc-08-eks lite → `destroy`**, then **inventory**. (`destroy` also removes the ALB if you forget the first step.)
