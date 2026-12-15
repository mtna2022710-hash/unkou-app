// Googleマップの住所変換（トラブル報告の「現在地をマーク」で使う）
// 中身はブラウザ用のAPIキー。Google Cloud 側で「このアプリのページからだけ使える」「Maps JavaScript API と Geocoding API だけ」に鍵をかけて使う。
// 空のままなら、OpenStreetMap で住所に直す（番地まで出ないことが多い）。
window.GMAPS_KEY = 'AIzaSyCXJx3v09dS1z2X5EVtLmzzYP4nqdweL3Y';   // Google Cloud「unkou-maps」の Maps Platform API Key（このアプリのページ・地図2機能だけに制限済み）
