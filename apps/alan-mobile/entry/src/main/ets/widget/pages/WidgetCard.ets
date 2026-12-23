interface CardRouterAction {
  action: string
  abilityName: string
}

/** Home-screen card. Keys mirror the FormBindingData built by EntryFormAbility. */
@Entry
@Component
struct WidgetCard {
  @LocalStorageProp('statusText') statusText: string = '正在连接…'
  @LocalStorageProp('lastLine') lastLine: string = '阿岚会在这里留下最近一句话。'
  @LocalStorageProp('updatedAt') updatedAt: string = ''

  private dotColor(): string {
    return this.statusText.includes('在线') && !this.statusText.includes('离线') ? '#34A853' : '#A8ADB4'
  }

  build() {
    Column() {
      Row() {
        Text('岚')
          .width(28)
          .height(28)
          .fontSize(18)
          .fontWeight(FontWeight.Bold)
          .fontColor('#33417A')
          .textAlign(TextAlign.Center)
          .backgroundColor('#E8F0FE')
          .borderRadius(14)

        Column() {
          Text('阿岚')
            .fontSize(16)
            .fontWeight(FontWeight.Bold)
            .fontColor('#1F1F1F')
            .maxLines(1)

          Row() {
            Text('●')
              .fontSize(9)
              .fontColor(this.dotColor())
            Text(this.statusText)
              .fontSize(12)
              .fontColor('#5A5F66')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
              .margin({ left: 4 })
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
          .margin({ top: 3 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 10 })

        if (this.updatedAt !== '') {
          Text(this.updatedAt)
            .fontSize(10)
            .fontColor('#9AA0A6')
            .maxLines(1)
            .margin({ left: 6 })
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      Text(this.lastLine)
        .width('100%')
        .layoutWeight(1)
        .margin({ top: 8 })
        .fontSize(13)
        .lineHeight(18)
        .fontColor('#222222')
        .maxLines(3)
        .textOverflow({ overflow: TextOverflow.Ellipsis })

      Text('点击和阿岚说话')
        .width('100%')
        .margin({ top: 6 })
        .fontSize(10)
        .fontColor('#8C9198')
    }
    .width('100%')
    .height('100%')
    .padding(14)
    .backgroundColor('#FFFDF9')
    .borderRadius(18)
    .alignItems(HorizontalAlign.Start)
    .onClick(() => {
      const action: CardRouterAction = { action: 'router', abilityName: 'EntryAbility' }
      postCardAction(this, action)
    })
  }
}
