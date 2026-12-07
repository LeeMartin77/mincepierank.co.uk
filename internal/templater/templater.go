package templater

import (
	"html/template"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/leemartin77/mincepierank.co.uk/internal/storage/types"
)

type PageDataHead struct {
	Title            string
	Description      string
	Keywords         string
	ShowCookieNotice bool
	ShowNotice       bool
	ReadOnly         bool
	HasNotice        bool
	Notice           string
	ShowBreadcrumb   bool
	IsAdminPage      bool
	Snow             bool
	MenuSettings     MenuSettings
	Breadcrumbs      []Link
}

type MenuSettings struct {
	ActiveYear      int64
	SignedIn        bool
	UserPiesEnabled bool
}

type Link struct {
	Label string
	URL   string
}

type PageDataFoot struct {
	Title string
	// IsAdminPage mirrors Head so the shared footer can stay off admin pages.
	// WritePage copies it from Head; handlers never set it directly.
	IsAdminPage bool
}

type PageData struct {
	Head     PageDataHead
	PageData interface{}
	Foot     PageDataFoot
}

type Templater interface {
	GenerateTemplate(template string, data interface{}) (io.Reader, error)
	// will prepend "page:" when finding template
	GeneratePage(page string, data PageData) (io.Reader, error)
	// WritePage renders page (prepending "page:") and writes it to w with
	// the given status and an html content type.
	WritePage(w http.ResponseWriter, status int, page string, data PageData)
	GetTemplater() *template.Template
}

func BreadcrumbsFromUrl(url string) []Link {
	retval := []Link{{URL: "/", Label: "Home"}}
	compoundUrl := ""
	for _, prt := range strings.Split(url, "/") {
		if prt == "" {
			continue
		}
		compoundUrl += "/" + prt
		retval = append(retval, Link{URL: compoundUrl, Label: humanise(prt)})
	}
	return retval
}

// humanise turns a URL slug into breadcrumb text: "all-pies" becomes
// "All Pies".
func humanise(prt string) string {
	words := strings.Split(prt, "-")
	for i, w := range words {
		if w == "" {
			continue
		}
		words[i] = strings.ToUpper(w[:1]) + w[1:]
	}
	return strings.Join(words, " ")
}

type PieCardData struct {
	ImgprssrPrefix string
	HasDate        bool
	PieLink        string
	CategoryLinks  []Link
	IsGold         bool
	Pie            interface{}
	Maker          types.Maker
	RankingTime    time.Time
}

type UserPieCardData struct {
	ImgprssrPrefix string
	PieLink        string
	MakerName      string
	Pie            types.UserPieYearly
	RankingSummary types.RankingSummary
}

type MakerCardData struct {
	ImgprssrPrefix string
	Year           int64
	Maker          types.Maker
}

type FilterLinks struct {
	ActiveFilters    []Link
	AvailableFilters []Link
}
