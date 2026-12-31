package runtime

import (
	"context"
	"crypto/sha256"
	"fmt"
	"regexp"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

var legacyProjectBindingID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// Keep this mapping in sync with the provisioning script in project.ts.
func projectBindingName(projectID string) string {
	if legacyProjectBindingID.MatchString(projectID) {
		return "factory-project-" + projectID
	}
	digest := sha256.Sum256([]byte(projectID))
	return fmt.Sprintf("factory-project-%x", digest[:20])
}

// Bindings are provisioned from Projects by a namespace administrator. Recipe clients can only submit work.
func projectAdmitted(ctx context.Context, reader client.Reader, namespace, projectID string) (bool, error) {
	var binding corev1.ConfigMap
	err := reader.Get(ctx, client.ObjectKey{Namespace: namespace, Name: projectBindingName(projectID)}, &binding)
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return projectID != "" && binding.Immutable != nil && *binding.Immutable && binding.Data["projectId"] == projectID, nil
}
