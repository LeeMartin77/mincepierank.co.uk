package website

import (
	"net/http"
	"strings"

	"github.com/leemartin77/mincepierank.co.uk/internal/templater"
)

// AbortNotFound renders the themed not-found page with a 404 status. Used for
// both unmatched routes (see NotFoundHandler) and routes that matched but the
// pie or brand no longer exists.
func (wrpr *WebsiteWrapper) AbortNotFound(w http.ResponseWriter, r *http.Request) {
	// admin pages are stock bootstrap chrome; a themed public 404 doesn't
	// belong there (and admin test fakes don't back the menu queries).
	if strings.HasPrefix(r.URL.Path, "/admin") {
		AbortStatus(w, http.StatusNotFound)
		return
	}
	ay, err := wrpr.storage.GetQuerier().GetActiveYear(r.Context())
	if err != nil {
		AbortStatus(w, http.StatusInternalServerError)
		return
	}
	piesEnabled, _ := wrpr.storage.GetUserPiesEnabled(r.Context())
	wrpr.htmlTemplater.WritePage(w, http.StatusNotFound, "notfound", templater.PageData{
		Head: templater.PageDataHead{
			Snow:        wrpr.snowing(r.Context()),
			Title:       "Not Found",
			Description: "This page has gone the way of last year's mince pies.",
			IsAdminPage: strings.HasPrefix(r.URL.Path, "/admin"),
			MenuSettings: templater.MenuSettings{
				ActiveYear:      ay,
				SignedIn:        SignedInFrom(r),
				UserPiesEnabled: piesEnabled,
			},
		},
	})
}
