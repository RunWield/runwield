package runtime

import (
	"context"
	"strings"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func TestLongRunNameBecomesAValidPodLabel(t *testing.T) {
	c, run := fixture(t)
	shortJob := c.job(metav1.ObjectMeta{Name: executionName(run)}, run)
	if label := shortJob.Spec.Template.Labels["factory.runwield.dev/run"]; label != run.Name {
		t.Fatalf("short run label changed: %q", label)
	}

	prefix := strings.Repeat("a", 63)
	run.Name = prefix + ".one"
	first := c.job(metav1.ObjectMeta{Name: executionName(run)}, run).Spec.Template.Labels["factory.runwield.dev/run"]
	if problems := validation.IsValidLabelValue(first); len(problems) > 0 {
		t.Fatalf("invalid long-name label %q: %v", first, problems)
	}
	run.Name = prefix + ".two"
	second := c.job(metav1.ObjectMeta{Name: executionName(run)}, run).Spec.Template.Labels["factory.runwield.dev/run"]
	if first == second {
		t.Fatalf("distinct names shared a worker label: %q", first)
	}
}

func TestSealedBatchChildWaitsForBindingBeforeFirstReconcile(t *testing.T) {
	ctx := context.Background()
	controller, _ := fixture(t)
	triage, batch := triageFixture(t, "batch")
	batch.Name = strings.Repeat("a", 63) + ".batch"
	binding := bindingForTest(batch.Namespace, batch.Spec.ProjectID)
	kube := fake.NewClientBuilder().WithScheme(controller.Scheme).
		WithStatusSubresource(&FactoryRun{}, &GitHubTriage{}, &StepExecution{}, &batchv1.Job{}).
		WithObjects(batch, binding).Build()
	controller.Client = kube
	controller.GitHubSecret = "fixture"
	triage.Client = kube

	intakeReconcile(t, triage, batch)
	intakeReconcile(t, triage, batch)
	if !batch.Status.SelectionSealed || len(batch.Status.Selected) != 10 {
		t.Fatalf("batch did not seal its selection: %+v", batch.Status)
	}
	var run FactoryRun
	runKey := client.ObjectKey{Namespace: batch.Namespace, Name: batch.Status.Selected[0].RunName}
	if err := kube.Get(ctx, runKey, &run); err != nil {
		t.Fatal(err)
	}
	if label := run.Labels["factory.runwield.dev/intake"]; label == batch.Name || len(validation.IsValidLabelValue(label)) > 0 {
		t.Fatalf("expected a bounded intake label, got %q", label)
	}
	run.UID = "ee3b1de8-4dda-4c58-a863-390a30a31c88"
	if err := kube.Update(ctx, &run); err != nil {
		t.Fatal(err)
	}
	if err := kube.Delete(ctx, binding); err != nil {
		t.Fatal(err)
	}

	result, err := controller.Reconcile(ctx, ctrl.Request{NamespacedName: runKey})
	if err != nil || result.RequeueAfter <= 0 {
		t.Fatalf("expected the sealed child to wait: %+v, %v", result, err)
	}
	if err := kube.Get(ctx, runKey, &run); err != nil || run.Status.Phase != "" {
		t.Fatalf("sealed child changed phase before restoration: %+v, %v", run.Status, err)
	}
	jobKey := client.ObjectKey{Namespace: run.Namespace, Name: executionName(&run)}
	if err := kube.Get(ctx, jobKey, &batchv1.Job{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected no worker without the binding, got %v", err)
	}

	forged := &FactoryRun{
		ObjectMeta: metav1.ObjectMeta{Namespace: run.Namespace, Labels: run.Labels},
		Spec:       run.DeepCopyObject().(*FactoryRun).Spec,
	}
	forged.Spec.Publication.IssueID = "99999"
	forged.Name = issueRunName(forged.Spec.Publication.RepositoryID, forged.Spec.Publication.IssueID)
	if err := kube.Create(ctx, forged); err != nil {
		t.Fatal(err)
	}
	reconcile(t, controller, forged)
	if err := kube.Get(ctx, client.ObjectKeyFromObject(forged), forged); err != nil || forged.Status.Phase != "Rejected" {
		t.Fatalf("copied intake label kept an unclaimed submission pending: %+v, %v", forged.Status, err)
	}

	mismatch := run.DeepCopyObject().(*FactoryRun)
	mismatch.Spec.Publication.IssueNumber++
	if claimed, err := hasSealedIssueClaim(ctx, kube, mismatch); err != nil || claimed {
		t.Fatalf("mismatched issue target matched a claim: %t, %v", claimed, err)
	}

	if err := kube.Create(ctx, bindingForTest(batch.Namespace, batch.Spec.ProjectID)); err != nil {
		t.Fatal(err)
	}
	reconcile(t, controller, &run)
	if err := kube.Get(ctx, jobKey, &batchv1.Job{}); err != nil {
		t.Fatalf("sealed child did not create its worker after restoration: %v", err)
	}
}
